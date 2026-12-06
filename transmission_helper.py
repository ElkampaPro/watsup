import os
import time
from typing import List, NamedTuple, Optional

class TransmissionResult(NamedTuple):
    total_count: int
    success_count: int
    succeeded_paths: List[str]
    failed_paths: List[str]
    aborted: bool
    fatal_error: Optional[str]
    final_message: str

def is_fatal_response(res: dict) -> bool:
    if not isinstance(res, dict):
        return False
    if res.get("offline_flag") is True:
        return True
    if res.get("status_code") == 401:
        return True
    error_msg = str(res.get("error", "")).lower()
    if "unauthorized" in error_msg:
        return True
    if "disconnected" in error_msg:
        return True
    return False

def is_retryable_response(res: dict, is_split: bool = False) -> bool:
    if not isinstance(res, dict):
        return False
    if res.get("cancelled") is True or is_fatal_response(res):
        return False
    status_code = res.get("status_code")
    if status_code in (400, 401, 403, 404, 409, 413, 422, 499):
        return False
    if isinstance(status_code, int) and (status_code >= 500 or status_code in (408, 429)):
        return True
    if is_split and status_code is None:
        return True
    return False

def _wait_with_cancel(seconds: float, sleep_fn, cancel_event) -> bool:
    if cancel_event is None:
        sleep_fn(seconds)
        return False
    return bool(cancel_event.wait(timeout=seconds))

def run_transmission_loop(
    files_to_send: List[str],
    target_jid: str,
    make_request_fn,
    split_fn,
    log_fn,
    cleanup_fn,
    sleep_fn=time.sleep,
    cancel_event=None,
    max_part_retries: int = 2
) -> TransmissionResult:
    files_to_process = list(files_to_send)
    total_files = len(files_to_process)

    log_fn(f"Starting sequential transmission of {total_files} files...")

    success_count = 0
    succeeded_paths = []
    failed_paths = []
    aborted = False
    cancelled = False
    fatal_error = None

    for index, filePath in enumerate(files_to_process):
        if cancel_event is not None and cancel_event.is_set():
            aborted = True
            cancelled = True
            fatal_error = "Transmission cancelled by user."
            for remaining_path in files_to_process[index:]:
                if remaining_path not in failed_paths:
                    failed_paths.append(remaining_path)
            break

        if not os.path.exists(filePath):
            log_fn(f"File not found: {filePath}. Skipping...")
            failed_paths.append(filePath)
            continue

        fileName = os.path.basename(filePath)
        file_num_str = f"({index + 1}/{total_files})"

        paths_to_send = [filePath]
        is_split = False
        temp_dir = None
        split_success = True

        try:
            try:
                split_res = split_fn(filePath)
                paths_to_send = split_res.paths
                is_split = split_res.is_split
                temp_dir = split_res.temp_dir
            except Exception as e:
                if cancel_event is not None and cancel_event.is_set():
                    log_fn(f"Cancelled during splitting of '{fileName}'.")
                    split_success = False
                    aborted = True
                    cancelled = True
                    fatal_error = "Transmission cancelled by user."
                    for remaining_path in files_to_process[index:]:
                        if remaining_path not in failed_paths:
                            failed_paths.append(remaining_path)
                    break
                log_fn(f"Skipping '{fileName}' due to splitting failure: {str(e)}")
                split_success = False
                failed_paths.append(filePath)
                continue

            for part_idx, path in enumerate(paths_to_send):
                if cancel_event is not None and cancel_event.is_set():
                    split_success = False
                    aborted = True
                    cancelled = True
                    fatal_error = "Transmission cancelled by user."
                    break

                partName = os.path.basename(path)
                if is_split:
                    part_str = f" [Part {part_idx + 1}/{len(paths_to_send)}]"
                    log_fn(f"Streaming file {index + 1} of {total_files}{part_str}: {partName}...")
                else:
                    log_fn(f"Streaming file {index + 1} of {total_files}: {fileName}...")

                if part_idx > 0:
                    if _wait_with_cancel(3, sleep_fn, cancel_event):
                        split_success = False
                        aborted = True
                        cancelled = True
                        fatal_error = "Transmission cancelled by user."
                        break

                payload = {
                    "filePath": path,
                    "recipient": target_jid
                }

                part_sent = False
                for attempt in range(max_part_retries + 1):
                    if cancel_event is not None and cancel_event.is_set():
                        split_success = False
                        aborted = True
                        cancelled = True
                        fatal_error = "Transmission cancelled by user."
                        break

                    t_start = time.time()
                    t_start_str = time.strftime("%H:%M:%S", time.localtime(t_start))
                    log_fn(f"-> Starting transmission of '{partName}' at {t_start_str}...")

                    res = None
                    try:
                        res = make_request_fn("/api/send", data=payload, timeout=1800)
                    except Exception as e:
                        t_end = time.time()
                        t_end_str = time.strftime("%H:%M:%S", time.localtime(t_end))
                        duration = t_end - t_start
                        log_fn(f"❌ Failed to send '{partName}' (Failed at {t_end_str} after {duration:.1f}s) due to exception: {str(e)}")
                        split_success = False
                        aborted = True
                        if cancel_event is not None and cancel_event.is_set():
                            cancelled = True
                            fatal_error = "Transmission cancelled by user."
                        else:
                            fatal_error = f"Worker exception: {str(e)}"
                        break

                    t_end = time.time()
                    t_end_str = time.strftime("%H:%M:%S", time.localtime(t_end))
                    duration = t_end - t_start

                    if isinstance(res, dict) and res.get("cancelled") is True:
                        log_fn(f"🛑 Cancelled transmission of '{partName}' at {t_end_str}.")
                        split_success = False
                        aborted = True
                        cancelled = True
                        fatal_error = "Transmission cancelled by user."
                        break

                    if isinstance(res, dict) and res.get("success", False):
                        log_fn(f"✅ Successfully sent '{partName}' (Completed at {t_end_str} in {duration:.1f}s)")
                        part_sent = True
                        break

                    error_msg = res.get("error", "Unknown transmission error") if isinstance(res, dict) else f"Invalid response from server: {res}"
                    if attempt < max_part_retries and is_retryable_response(res, is_split=is_split):
                        retry_wait = 5 * (attempt + 1)
                        log_fn(f"⚠️ Transient error sending '{partName}' (attempt {attempt + 1}/{max_part_retries + 1}). Retrying in {retry_wait}s...")
                        if _wait_with_cancel(retry_wait, sleep_fn, cancel_event):
                            split_success = False
                            aborted = True
                            cancelled = True
                            fatal_error = "Transmission cancelled by user."
                            break
                        continue

                    log_fn(f"❌ Failed to send '{partName}' (Failed at {t_end_str} after {duration:.1f}s). Error: {error_msg}")
                    split_success = False
                    if is_fatal_response(res):
                        aborted = True
                        fatal_error = error_msg
                    break

                if not part_sent:
                    break
        finally:
            if temp_dir:
                try:
                    success = cleanup_fn(temp_dir)
                    if not success:
                        log_fn(f"Cleanup failure for {temp_dir}")
                except Exception as e:
                    log_fn(f"Cleanup failure for {temp_dir}: {str(e)}")
            else:
                if is_split:
                    log_fn("Warning: is_split is True but temp_dir is None. No cleanup performed.")

        if split_success:
            success_count += 1
            succeeded_paths.append(filePath)
            log_fn(f"Successfully sent {file_num_str}: {fileName}")
        else:
            if filePath not in failed_paths:
                failed_paths.append(filePath)
            if cancelled:
                for remaining_path in files_to_process[index + 1:]:
                    if remaining_path not in failed_paths:
                        failed_paths.append(remaining_path)
                log_fn("Transmission queue cancelled by user.")
                break
            log_fn(f"Failed to send {file_num_str}: {fileName}")
            if aborted:
                log_fn("Fatal communication error encountered. Aborting transmission queue.")
                break

        if index < total_files - 1 and not aborted:
            log_fn("Waiting 5 seconds before starting next transfer...")
            if _wait_with_cancel(5, sleep_fn, cancel_event):
                aborted = True
                cancelled = True
                fatal_error = "Transmission cancelled by user."
                for remaining_path in files_to_process[index + 1:]:
                    if remaining_path not in failed_paths:
                        failed_paths.append(remaining_path)
                break

    if cancelled:
        final_message = "Transmission cancelled by user."
    elif success_count == total_files:
        final_message = f"All {total_files} files streamed and sent successfully!"
    elif success_count > 0:
        final_message = f"Queue completed with warnings: Sent {success_count} of {total_files} files successfully."
    else:
        final_message = "All file transmissions in the queue failed."

    return TransmissionResult(
        total_count=total_files,
        success_count=success_count,
        succeeded_paths=succeeded_paths,
        failed_paths=failed_paths,
        aborted=aborted,
        fatal_error=fatal_error,
        final_message=final_message
    )
