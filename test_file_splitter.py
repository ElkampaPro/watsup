import errno
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from collections import namedtuple
from unittest.mock import MagicMock, patch
import file_splitter

class _FakePopenProc:
    def __init__(self, poll_fn=None, wait_fn=None, on_terminate=None, returncode=0):
        self._poll_fn = poll_fn or (lambda: returncode)
        self._wait_fn = wait_fn or (lambda timeout=None: returncode)
        self._on_terminate = on_terminate
        self.returncode = returncode
        self.terminated = False
        self.killed = False

    def poll(self):
        res = self._poll_fn()
        if res is not None:
            self.returncode = res
        return res

    def wait(self, timeout=None):
        return self._wait_fn(timeout=timeout)

    def terminate(self):
        self.terminated = True
        if self._on_terminate:
            self._on_terminate()

    def kill(self):
        self.killed = True


class TestFileSplitter(unittest.TestCase):
    def setUp(self):
        self.temp_root = tempfile.mkdtemp()
        self.log_messages = []
        self.log_fn = lambda msg: self.log_messages.append(msg)

    def tearDown(self):
        shutil.rmtree(self.temp_root, ignore_errors=True)

    def test_format_bytes(self):
        self.assertEqual(file_splitter.format_bytes(0), "0 Bytes")
        self.assertEqual(file_splitter.format_bytes(1024), "1.0 KB")
        self.assertEqual(file_splitter.format_bytes(1024 * 1024), "1.0 MB")
        self.assertEqual(file_splitter.format_bytes(1950 * 1024 * 1024), "1.9 GB")

    def test_safe_cleanup_temp_dir_refuses_unsafe_paths(self):
        # Empty path returns False (skipped)
        self.assertFalse(file_splitter.safe_cleanup_temp_dir("", self.temp_root, self.log_fn))

        # Unsafe paths raise ValueError
        with self.assertRaises(ValueError):
            file_splitter.safe_cleanup_temp_dir(self.temp_root, self.temp_root, self.log_fn)
        with self.assertRaises(ValueError):
            file_splitter.safe_cleanup_temp_dir("/", self.temp_root, self.log_fn)
        with self.assertRaises(ValueError):
            file_splitter.safe_cleanup_temp_dir("C:\\", self.temp_root, self.log_fn)
        with self.assertRaises(ValueError):
            file_splitter.safe_cleanup_temp_dir(os.path.join(self.temp_root, "..", "sibling"), self.temp_root, self.log_fn)

        bad_pattern = os.path.join(self.temp_root, "not_watsup_temp_split_")
        os.makedirs(bad_pattern, exist_ok=True)
        with self.assertRaises(ValueError):
            file_splitter.safe_cleanup_temp_dir(bad_pattern, self.temp_root, self.log_fn)

    def test_safe_cleanup_temp_dir_symlink_escape_rejection(self):
        victim_dir = os.path.join(self.temp_root, "..", "victim_dir_external")
        os.makedirs(victim_dir, exist_ok=True)
        victim_file = os.path.join(victim_dir, "safe.txt")
        with open(victim_file, "w") as f:
            f.write("safe")

        temp_dir_sym = os.path.join(self.temp_root, "watsup_temp_split_sym")

        original_realpath = os.path.realpath
        def mock_realpath(path):
            if path == temp_dir_sym:
                return original_realpath(victim_dir)
            return original_realpath(path)

        with patch('os.path.realpath', side_effect=mock_realpath):
            with self.assertRaises(ValueError):
                file_splitter.safe_cleanup_temp_dir(temp_dir_sym, self.temp_root, self.log_fn)

        self.assertTrue(os.path.exists(victim_dir))
        self.assertTrue(os.path.exists(victim_file))
        shutil.rmtree(victim_dir, ignore_errors=True)

    def test_safe_cleanup_temp_dir_deletes_valid_path(self):
        valid_dir = os.path.join(self.temp_root, "watsup_temp_split_test")
        os.makedirs(valid_dir, exist_ok=True)
        self.assertTrue(file_splitter.safe_cleanup_temp_dir(valid_dir, self.temp_root, self.log_fn))
        self.assertFalse(os.path.exists(valid_dir))

    def test_split_large_file_below_limit(self):
        test_file = os.path.join(self.temp_root, "small.txt")
        with open(test_file, "wb") as f:
            f.write(b"hello")
        res = file_splitter.split_large_file(test_file, self.temp_root, self.log_fn, max_split_size=100)
        self.assertEqual(res.paths, [test_file])
        self.assertFalse(res.is_split)
        self.assertIsNone(res.temp_dir)

    def test_split_large_file_raw_fallback(self):
        test_file = os.path.join(self.temp_root, "large.txt")
        with open(test_file, "wb") as f:
            f.write(b"x" * 25)
        with patch('shutil.which', return_value=None):
            res = file_splitter.split_large_file(test_file, self.temp_root, self.log_fn, max_split_size=10)
            self.assertTrue(res.is_split)
            self.assertIsNotNone(res.temp_dir)
            self.assertEqual(len(res.paths), 4)
            self.assertEqual(os.path.basename(res.paths[-1]), "manifest.txt")
            self.assertEqual(os.path.basename(res.paths[0]), "large.txt.part001")

            self.assertEqual(os.path.getsize(res.paths[0]), 9)
            self.assertEqual(os.path.getsize(res.paths[1]), 9)
            self.assertEqual(os.path.getsize(res.paths[2]), 7)

    def test_split_large_file_manifest_write_failure(self):
        test_file = os.path.join(self.temp_root, "large.txt")
        with open(test_file, "wb") as f:
            f.write(b"x" * 25)

        original_open = open
        def mock_open(file, mode='r', *args, **kwargs):
            if 'w' in mode and "manifest.txt" in file:
                raise IOError("Permission denied")
            return original_open(file, mode, *args, **kwargs)

        with patch('shutil.which', return_value=None), \
             patch('builtins.open', side_effect=mock_open):
            res = file_splitter.split_large_file(test_file, self.temp_root, self.log_fn, max_split_size=10)
            self.assertTrue(res.is_split)
            for p in res.paths:
                self.assertNotEqual(os.path.basename(p), "manifest.txt")

    def test_split_large_file_rar_success(self):
        test_file = os.path.join(self.temp_root, "large.txt")
        with open(test_file, "wb") as f:
            f.write(b"x" * 25)

        def mock_popen(cmd, *args, **kwargs):
            self.assertIn("-ep", cmd)
            self.assertIn("-@", cmd)
            self.assertIn("--", cmd)
            temp_dir = os.path.dirname(cmd[-2])
            for i in range(1, 3):
                with open(os.path.join(temp_dir, f"large.txt.part{i:02d}.rar"), "wb") as f_rar:
                    f_rar.write(b"rarpart")
            return _FakePopenProc(returncode=0)

        with patch('shutil.which', return_value="/usr/bin/rar"), \
             patch('subprocess.Popen', side_effect=mock_popen):
            res = file_splitter.split_large_file(test_file, self.temp_root, self.log_fn, max_split_size=10)
            self.assertTrue(res.is_split)
            self.assertEqual(len(res.paths), 3)
            self.assertEqual(os.path.basename(res.paths[-1]), "manifest.txt")
            self.assertTrue(res.paths[0].endswith(".part01.rar"))

    def test_split_large_file_rar_input_file_extension(self):
        test_file = os.path.join(self.temp_root, "archive.rar")
        with open(test_file, "wb") as f:
            f.write(b"x" * 25)

        def mock_popen(cmd, *args, **kwargs):
            temp_dir = os.path.dirname(cmd[-2])
            # rar strips trailing .rar from archive base before appending .partN.rar
            for i in range(1, 3):
                with open(os.path.join(temp_dir, f"archive.part{i}.rar"), "wb") as f_rar:
                    f_rar.write(b"rarpart")
            return _FakePopenProc(returncode=0)

        with patch('shutil.which', return_value="/usr/bin/rar"), \
             patch('subprocess.Popen', side_effect=mock_popen):
            res = file_splitter.split_large_file(test_file, self.temp_root, self.log_fn, max_split_size=10)
            self.assertTrue(res.is_split)
            self.assertEqual(len(res.paths), 3)
            self.assertEqual(os.path.basename(res.paths[0]), "archive.part1.rar")
            self.assertEqual(os.path.basename(res.paths[1]), "archive.part2.rar")
            self.assertEqual(os.path.basename(res.paths[2]), "manifest.txt")

    def test_format_bytes_edge_cases(self):
        self.assertEqual(file_splitter.format_bytes(-10), "0 Bytes")
        self.assertEqual(file_splitter.format_bytes(0), "0 Bytes")
        self.assertEqual(file_splitter.format_bytes(5 * (1024 ** 5)), "5120.0 TB")

    def test_split_large_file_rar_timeout_fallback(self):
        test_file = os.path.join(self.temp_root, "large.txt")
        with open(test_file, "wb") as f:
            f.write(b"x" * 25)

        fake_proc = _FakePopenProc(poll_fn=lambda: None)
        with patch('shutil.which', return_value="/usr/bin/rar"), \
             patch('subprocess.Popen', return_value=fake_proc), \
             patch('file_splitter.time.monotonic', side_effect=[0.0, 999999.0]):
            res = file_splitter.split_large_file(test_file, self.temp_root, self.log_fn, max_split_size=10)
            self.assertTrue(fake_proc.terminated)
            self.assertTrue(res.is_split)
            self.assertEqual(len(res.paths), 4)
            self.assertTrue(res.paths[0].endswith(".part001"))

    def test_split_large_file_rar_cancel_terminates_process_immediately(self):
        test_file = os.path.join(self.temp_root, "large_rar_cancel.bin")
        with open(test_file, "wb") as f:
            f.write(b"x" * 25)

        cancel_event = threading.Event()
        holder = {}

        def mock_popen(cmd, *args, **kwargs):
            temp_dir = os.path.dirname(cmd[-2])
            with open(os.path.join(temp_dir, "partial.part01.rar"), "wb") as f_rar:
                f_rar.write(b"partial")

            def poll_then_cancel():
                if not cancel_event.is_set():
                    cancel_event.set()
                return None

            proc = _FakePopenProc(poll_fn=poll_then_cancel)
            holder["proc"] = proc
            return proc

        with patch('shutil.which', return_value="/usr/bin/rar"), \
             patch('subprocess.Popen', side_effect=mock_popen):
            with self.assertRaises(RuntimeError):
                file_splitter.split_large_file(
                    test_file,
                    self.temp_root,
                    self.log_fn,
                    max_split_size=10,
                    cancel_event=cancel_event
                )

        self.assertTrue(holder["proc"].terminated)
        leftover = [d for d in os.listdir(self.temp_root) if d.startswith("watsup_temp_split_")]
        self.assertEqual(leftover, [])

    def test_split_large_file_insufficient_disk_space_raises_enospc(self):
        test_file = os.path.join(self.temp_root, "large.bin")
        with open(test_file, "wb") as f:
            f.write(b"x" * 25)

        DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])
        with patch("shutil.disk_usage", return_value=DiskUsage(total=1000, used=990, free=10)):
            with self.assertRaises(OSError) as ctx:
                file_splitter.split_large_file(test_file, self.temp_root, self.log_fn, max_split_size=10)
            self.assertEqual(ctx.exception.errno, errno.ENOSPC)
        leftover = [d for d in os.listdir(self.temp_root) if d.startswith("watsup_temp_split_")]
        self.assertEqual(leftover, [])

    def test_cleanup_orphaned_temp_dirs_removes_only_matching_non_symlink_dirs(self):
        orphan_dir = os.path.join(self.temp_root, "watsup_temp_split_orphan1")
        other_dir = os.path.join(self.temp_root, "user_downloads")
        matching_file = os.path.join(self.temp_root, "watsup_temp_split_not_a_dir")
        os.makedirs(orphan_dir)
        os.makedirs(other_dir)
        with open(matching_file, "w") as f:
            f.write("keep")

        cleaned = file_splitter.cleanup_orphaned_temp_dirs(self.temp_root, self.log_fn)
        self.assertEqual(cleaned, 1)
        self.assertFalse(os.path.exists(orphan_dir))
        self.assertTrue(os.path.exists(other_dir))
        self.assertTrue(os.path.exists(matching_file))

    def test_split_large_file_cancel_event_aborts_and_cleans_temp_dir(self):
        test_file = os.path.join(self.temp_root, "large_cancel.bin")
        with open(test_file, "wb") as f:
            f.write(b"x" * 25)

        cancel_event = threading.Event()
        original_open = open

        def cancelling_open(file, mode="r", *args, **kwargs):
            handle = original_open(file, mode, *args, **kwargs)
            if "w" in mode and "watsup_temp_split_" in file:
                cancel_event.set()
            return handle

        with patch("shutil.which", return_value=None), \
             patch("builtins.open", side_effect=cancelling_open):
            with self.assertRaises(RuntimeError):
                file_splitter.split_large_file(
                    test_file,
                    self.temp_root,
                    self.log_fn,
                    max_split_size=10,
                    cancel_event=cancel_event
                )
        leftover = [d for d in os.listdir(self.temp_root) if d.startswith("watsup_temp_split_")]
        self.assertEqual(leftover, [])

    def test_import_safety(self):
        temp_dir = tempfile.mkdtemp()
        try:
            script_path = os.path.join(temp_dir, "verify_import.py")
            file_splitter_abs = os.path.abspath("file_splitter.py")

            script_code = f"""
import sys
import os
import importlib.util

spec = importlib.util.spec_from_file_location("file_splitter", r"{file_splitter_abs}")
module = importlib.util.module_from_spec(spec)
sys.modules["file_splitter"] = module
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

if __name__ == '__main__':
    unittest.main()
