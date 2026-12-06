import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import MagicMock, patch
import transmission_helper

class TestTransmissionHelper(unittest.TestCase):
    def test_is_fatal_response(self):
        self.assertTrue(transmission_helper.is_fatal_response({"offline_flag": True}))
        self.assertTrue(transmission_helper.is_fatal_response({"status_code": 401}))
        self.assertTrue(transmission_helper.is_fatal_response({"error": "Unauthorized Access"}))
        self.assertTrue(transmission_helper.is_fatal_response({"error": "WhatsApp engine disconnected"}))
        self.assertFalse(transmission_helper.is_fatal_response({"success": False, "error": "timeout"}))
        self.assertFalse(transmission_helper.is_fatal_response({}))

    def test_run_transmission_loop_happy_path(self):
        temp_dir = tempfile.mkdtemp()
        try:
            files = [
                os.path.join(temp_dir, "f1.txt"),
                os.path.join(temp_dir, "f2.txt")
            ]
            for f in files:
                with open(f, "wb") as out:
                    out.write(b"content")

            log_msgs = []
            log_fn = lambda m: log_msgs.append(m)

            from file_splitter import SplitResult
            split_fn = MagicMock(return_value=SplitResult(paths=[files[0]], is_split=False, temp_dir=None))

            make_request = MagicMock(return_value={"success": True})
            cleanup_fn = MagicMock(return_value=True)
            sleep_fn = MagicMock()

            split_fn.side_effect = [
                SplitResult(paths=[files[0]], is_split=False, temp_dir=None),
                SplitResult(paths=[files[1]], is_split=False, temp_dir=None)
            ]

            res = transmission_helper.run_transmission_loop(
                files_to_send=files,
                target_jid="123@s.whatsapp.net",
                make_request_fn=make_request,
                split_fn=split_fn,
                log_fn=log_fn,
                cleanup_fn=cleanup_fn,
                sleep_fn=sleep_fn
            )

            self.assertEqual(res.total_count, 2)
            self.assertEqual(res.success_count, 2)
            self.assertEqual(res.succeeded_paths, files)
            self.assertEqual(res.failed_paths, [])
            self.assertFalse(res.aborted)
            self.assertIsNone(res.fatal_error)
            sleep_fn.assert_called_once_with(5)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_run_transmission_loop_fatal_abort(self):
        temp_dir = tempfile.mkdtemp()
        try:
            files = [
                os.path.join(temp_dir, "f1.txt"),
                os.path.join(temp_dir, "f2.txt")
            ]
            for f in files:
                with open(f, "wb") as out:
                    out.write(b"content")

            log_msgs = []
            log_fn = lambda m: log_msgs.append(m)

            from file_splitter import SplitResult
            split_fn = MagicMock(side_effect=[
                SplitResult(paths=[files[0]], is_split=False, temp_dir=None),
                SplitResult(paths=[files[1]], is_split=False, temp_dir=None)
            ])

            make_request = MagicMock(return_value={"success": False, "status_code": 401, "error": "Unauthorized"})
            cleanup_fn = MagicMock(return_value=True)
            sleep_fn = MagicMock()

            res = transmission_helper.run_transmission_loop(
                files_to_send=files,
                target_jid="123@s.whatsapp.net",
                make_request_fn=make_request,
                split_fn=split_fn,
                log_fn=log_fn,
                cleanup_fn=cleanup_fn,
                sleep_fn=sleep_fn
            )

            self.assertEqual(res.total_count, 2)
            self.assertEqual(res.success_count, 0)
            self.assertEqual(res.succeeded_paths, [])
            self.assertEqual(res.failed_paths, [files[0]])
            self.assertTrue(res.aborted)
            self.assertEqual(res.fatal_error, "Unauthorized")
            sleep_fn.assert_not_called()
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_run_transmission_loop_generic_exception(self):
        temp_dir = tempfile.mkdtemp()
        try:
            files = [
                os.path.join(temp_dir, "f1.txt"),
                os.path.join(temp_dir, "f2.txt"),
                os.path.join(temp_dir, "f3.txt")
            ]
            for f in files:
                with open(f, "wb") as out:
                    out.write(b"content")

            log_msgs = []
            log_fn = lambda m: log_msgs.append(m)

            from file_splitter import SplitResult
            split_fn = MagicMock(side_effect=[
                SplitResult(paths=[files[0]], is_split=False, temp_dir=None),
                SplitResult(paths=[files[1]], is_split=False, temp_dir=None),
                SplitResult(paths=[files[2]], is_split=False, temp_dir=None)
            ])

            def mock_request(path, data, timeout):
                if "f1.txt" in data["filePath"]:
                    return {"success": True}
                elif "f2.txt" in data["filePath"]:
                    raise RuntimeError("Socket timeout")
                return {"success": True}

            make_request = MagicMock(side_effect=mock_request)
            cleanup_fn = MagicMock(return_value=True)
            sleep_fn = MagicMock()

            res = transmission_helper.run_transmission_loop(
                files_to_send=files,
                target_jid="123@s.whatsapp.net",
                make_request_fn=make_request,
                split_fn=split_fn,
                log_fn=log_fn,
                cleanup_fn=cleanup_fn,
                sleep_fn=sleep_fn
            )

            self.assertEqual(res.total_count, 3)
            self.assertEqual(res.success_count, 1)
            self.assertEqual(res.succeeded_paths, [files[0]])
            self.assertTrue(res.aborted)
            self.assertEqual(res.fatal_error, "Worker exception: Socket timeout")
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_run_transmission_loop_victim_preservation(self):
        temp_dir = tempfile.mkdtemp()
        try:
            victim_file = os.path.join(temp_dir, "victim.txt")
            with open(victim_file, "wb") as f:
                f.write(b"victim_data")

            log_msgs = []
            log_fn = lambda m: log_msgs.append(m)

            from file_splitter import SplitResult
            split_fn = MagicMock(return_value=SplitResult(paths=[victim_file], is_split=True, temp_dir=None))

            make_request = MagicMock(return_value={"success": True})
            cleanup_fn = MagicMock(return_value=True)
            sleep_fn = MagicMock()

            res = transmission_helper.run_transmission_loop(
                files_to_send=[victim_file],
                target_jid="123@s.whatsapp.net",
                make_request_fn=make_request,
                split_fn=split_fn,
                log_fn=log_fn,
                cleanup_fn=cleanup_fn,
                sleep_fn=sleep_fn
            )

            self.assertEqual(res.success_count, 1)
            # Verify victim file is NOT deleted!
            self.assertTrue(os.path.exists(victim_file))
            cleanup_fn.assert_not_called()
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_run_transmission_loop_cleanup_failure_logged(self):
        temp_dir = tempfile.mkdtemp()
        try:
            test_file = os.path.join(temp_dir, "f1.txt")
            with open(test_file, "wb") as f:
                f.write(b"content")

            log_msgs = []
            log_fn = lambda m: log_msgs.append(m)

            from file_splitter import SplitResult
            split_fn = MagicMock(return_value=SplitResult(paths=[test_file], is_split=True, temp_dir=temp_dir))

            make_request = MagicMock(return_value={"success": True})
            cleanup_fn = MagicMock(return_value=False)
            sleep_fn = MagicMock()

            res = transmission_helper.run_transmission_loop(
                files_to_send=[test_file],
                target_jid="123@s.whatsapp.net",
                make_request_fn=make_request,
                split_fn=split_fn,
                log_fn=log_fn,
                cleanup_fn=cleanup_fn,
                sleep_fn=sleep_fn
            )

            self.assertEqual(res.success_count, 1)
            cleanup_fn.assert_called_once_with(temp_dir)
            # Verify that cleanup failure was logged
            logged_failures = [m for m in log_msgs if f"Cleanup failure for {temp_dir}" in m]
            self.assertTrue(len(logged_failures) > 0)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_import_safety(self):
        temp_dir = tempfile.mkdtemp()
        try:
            script_path = os.path.join(temp_dir, "verify_import.py")
            transmission_helper_abs = os.path.abspath("transmission_helper.py")

            script_code = f"""
import sys
import os
import importlib.util

spec = importlib.util.spec_from_file_location("transmission_helper", r"{transmission_helper_abs}")
module = importlib.util.module_from_spec(spec)
sys.modules["transmission_helper"] = module
spec.loader.exec_module(module)

assert "tkinter" not in sys.modules, "Tkinter was imported"
assert not [f for f in os.listdir(".") if f != "verify_import.py"], "Files created in CWD"
print("ok")
"""
            with open(script_path, "w", encoding="utf-8") as f:
                f.write(script_code)

            out = subprocess.check_output([sys.executable, script_path], cwd=temp_dir, text=True).strip()
            self.assertEqual(out, "ok")
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_run_transmission_loop_retries_transient_part_failure_and_succeeds(self):
        temp_dir = tempfile.mkdtemp()
        try:
            orig_file = os.path.join(temp_dir, "big.bin")
            p1 = os.path.join(temp_dir, "big.bin.part001")
            p2 = os.path.join(temp_dir, "big.bin.part002")
            for p in (orig_file, p1, p2):
                with open(p, "wb") as f:
                    f.write(b"data")

            from file_splitter import SplitResult
            split_fn = MagicMock(return_value=SplitResult(paths=[p1, p2], is_split=True, temp_dir=temp_dir))
            cleanup_fn = MagicMock(return_value=True)
            sleep_fn = MagicMock()
            log_msgs = []
            attempts = []

            def mock_request(path, data, timeout):
                attempts.append(data["filePath"])
                if data["filePath"] == p2 and attempts.count(p2) == 1:
                    return {"success": False, "status_code": 500, "error": "Temporary failure"}
                return {"success": True}

            res = transmission_helper.run_transmission_loop(
                files_to_send=[orig_file],
                target_jid="123@s.whatsapp.net",
                make_request_fn=mock_request,
                split_fn=split_fn,
                log_fn=lambda m: log_msgs.append(m),
                cleanup_fn=cleanup_fn,
                sleep_fn=sleep_fn,
                max_part_retries=2
            )

            self.assertEqual(res.success_count, 1)
            self.assertEqual(res.failed_paths, [])
            self.assertEqual(attempts.count(p2), 2)
            sleep_fn.assert_any_call(3)
            sleep_fn.assert_any_call(5)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_run_transmission_loop_does_not_retry_400_or_fatal_errors(self):
        temp_dir = tempfile.mkdtemp()
        try:
            f1 = os.path.join(temp_dir, "bad.bin")
            with open(f1, "wb") as f:
                f.write(b"x")

            from file_splitter import SplitResult
            for status_code in (400, 401):
                split_fn = MagicMock(return_value=SplitResult(paths=[f1], is_split=False, temp_dir=None))
                make_request = MagicMock(return_value={"success": False, "status_code": status_code, "error": "Fail"})
                sleep_fn = MagicMock()

                res = transmission_helper.run_transmission_loop(
                    files_to_send=[f1],
                    target_jid="123@s.whatsapp.net",
                    make_request_fn=make_request,
                    split_fn=split_fn,
                    log_fn=lambda m: None,
                    cleanup_fn=MagicMock(),
                    sleep_fn=sleep_fn,
                    max_part_retries=2
                )
                self.assertEqual(res.success_count, 0)
                self.assertEqual(make_request.call_count, 1)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_run_transmission_loop_cancel_event_stops_and_cleans_up(self):
        temp_dir = tempfile.mkdtemp()
        try:
            f1 = os.path.join(temp_dir, "f1.bin")
            f2 = os.path.join(temp_dir, "f2.bin")
            for p in (f1, f2):
                with open(p, "wb") as f:
                    f.write(b"x")

            from file_splitter import SplitResult
            split_dir = os.path.join(temp_dir, "watsup_temp_split_x")
            os.makedirs(split_dir)
            split_fn = MagicMock(return_value=SplitResult(paths=[f1], is_split=True, temp_dir=split_dir))
            cleanup_fn = MagicMock(return_value=True)
            cancel_event = threading.Event()
            seen_paths = []

            def mock_request(path, data, timeout):
                seen_paths.append(data["filePath"])
                cancel_event.set()
                return {"success": False, "status_code": 499, "cancelled": True, "error": "Upload cancelled by user."}

            res = transmission_helper.run_transmission_loop(
                files_to_send=[f1, f2],
                target_jid="123@s.whatsapp.net",
                make_request_fn=mock_request,
                split_fn=split_fn,
                log_fn=lambda m: None,
                cleanup_fn=cleanup_fn,
                cancel_event=cancel_event
            )

            self.assertTrue(res.aborted)
            self.assertEqual(res.final_message, "Transmission cancelled by user.")
            self.assertEqual(seen_paths, [f1])
            self.assertEqual(res.failed_paths, [f1, f2])
            cleanup_fn.assert_called_once_with(split_dir)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

if __name__ == '__main__':
    unittest.main()
