"""Run on a temporary server copy. Never open a user's shelf or contact AI."""
import importlib
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.parse import quote


class ShelfTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.root = Path(folder.name)
        shutil.copytree(Path(__file__).resolve().parents[1] / "server", cls.root / "fixture_server")
        sys.path.insert(0, folder.name)
        cls.addClassCleanup(sys.path.remove, folder.name)
        cls.store = importlib.import_module("fixture_server.store")
        cls.routes = importlib.import_module("fixture_server.routes")
        cls.ai = importlib.import_module("fixture_server.ai")
        cls.file = Path(cls.store.LIBRARY_FILE)
        assert cls.file.is_relative_to(cls.root)

    def setUp(self):
        self.book = "读 书.txt"
        self.source = Path(self.store.BOOKS_DIR) / self.book
        self.source.write_text("original", encoding="utf-8")
        self.meta = {"title": "书名", "author": "作者", "category": "A",
                     "progress": 0.62, "notes": [{"id": "n", "content": "笔记"}], "page": 7}
        self.file.write_text(json.dumps({"books": {self.book: self.meta}}), encoding="utf-8")

    def soft_delete(self):
        handler = Mock()
        self.routes.Handler._api_delete_book(handler, quote(self.book))
        self.assertEqual(handler._json.call_args.args[0], 200)

    def test_http_roundtrip_and_repeat(self):
        self.soft_delete()
        self.soft_delete()
        self.assertIsNone(self.store.restore_from_trash(self.book)[1])
        self.assertEqual(self.store.load_library()["books"][self.book], self.meta)

    def test_agent_roundtrip_with_legacy_key(self):
        self.file.write_text(json.dumps({"books": {quote(self.book): self.meta}}), encoding="utf-8")
        self.ai._tool_delete_book({"book_id": self.book}, {})
        self.assertEqual(self.store.load_library()["books"], {})
        self.ai._tool_restore_book({"book_id": self.book}, {})
        self.assertEqual(self.store.load_library()["books"], {self.book: self.meta})

    def test_restore_does_not_replace_another_record(self):
        self.soft_delete()
        lib = self.store.load_library()
        lib["books"][self.book] = {"title": "new"}
        self.store.save_library(lib)
        self.assertTrue(self.store.restore_from_trash(self.book)[1])
        self.assertEqual(self.store.load_library()["books"][self.book], {"title": "new"})
        self.assertIn(self.book, self.store.load_library()["trash"])

    def test_failed_removal_keeps_trash_index(self):
        self.soft_delete()
        lib = self.store.load_library()
        lib["trash"][self.book]["deletedAt"] = 1
        self.store.save_library(lib)
        with patch.object(self.store.os, "remove", side_effect=PermissionError("busy")):
            self.assertEqual(self.store.clean_expired_trash(), [])
            self.assertTrue(self.store.permanently_delete_from_trash(self.book)[1])
        self.assertIn(self.book, self.store.load_library()["trash"])

    def test_changed_file_and_bad_dates_are_not_auto_purged(self):
        self.soft_delete()
        self.source.write_text("updated file of a different size", encoding="utf-8")
        lib = self.store.load_library()
        lib["trash"][self.book]["deletedAt"] = 1
        lib["trash"]["unknown.txt"] = {"title": "missing timestamp"}
        self.store.save_library(lib)
        with patch.object(self.store.os, "remove") as remove:
            self.assertEqual(self.store.clean_expired_trash(), [])
            remove.assert_not_called()

    def test_legacy_trash_recovers_title_progress_and_notes(self):
        self.store.save_library({"books": {}, "trash": {self.book: {
            "title": "old", "progress": 0.4, "notes": [{"content": "old"}], "originalCategory": "A",
        }}})
        self.assertIsNone(self.store.restore_from_trash(self.book)[1])
        restored = self.store.load_library()["books"][self.book]
        self.assertEqual(restored["title"], "old")
        self.assertEqual(restored["progress"], 0.4)
        self.assertEqual(restored["notes"], [{"content": "old"}])

    def test_corrupt_data_never_becomes_an_empty_shelf(self):
        for raw in ['{"books":', 'null', '{"books":[]}', '{"trash":{"book":null}}']:
            self.file.write_text(raw)
            with self.assertRaises(ValueError):
                self.store.load_library()
            with self.assertRaises(ValueError):
                self.store.save_library({"books": {}})
            self.assertEqual(self.file.read_text(), raw)

    def test_stale_update_cannot_drop_a_saved_note(self):
        shelf = self.store.load_library()
        stale = self.store.load_library()
        shelf["books"][self.book]["notes"].append({"content": "new"})
        self.store.save_library(shelf)
        stale["books"][self.book]["progress"] = 0.8
        with self.assertRaises(ValueError):
            self.store.save_library(stale)
        self.assertEqual(len(self.store.load_library()["books"][self.book]["notes"]), 2)

    def test_replace_failure_preserves_original_and_removes_temporary_file(self):
        before = self.file.read_bytes()
        files = set(self.file.parent.iterdir())
        with patch.object(self.store.os, "replace", side_effect=OSError("busy")):
            with self.assertRaises(OSError):
                self.store.save_library({"books": {}})
        self.assertEqual(self.file.read_bytes(), before)
        self.assertEqual(set(self.file.parent.iterdir()), files)

    def test_encoded_web_progress_and_notes_survive_restore(self):
        handler = Mock()
        handler._read_body.return_value = b'{"progress":0.84,"page":21}'
        self.routes.Handler._api_save_progress(handler, quote(self.book))
        handler._read_body.return_value = b'{"id":"new","content":"new note"}'
        self.routes.Handler._api_notes(handler, quote(self.book))
        self.assertEqual(list(self.store.load_library()["books"]), [self.book])
        self.soft_delete()
        self.assertIsNone(self.store.restore_from_trash(self.book)[1])
        for endpoint in ["notes", "progress"]:
            self.routes.Handler._api_get(handler, ["api", "books", quote(self.book), endpoint], None)
            data = handler._json.call_args.args[1]
            if endpoint == "notes":
                self.assertEqual([x["id"] for x in data["notes"]], ["n", "new"])
            else:
                self.assertEqual(data["page"], 21)
                self.assertEqual(data["progress"], 0.84)

    def test_trash_rejects_late_progress_updates(self):
        self.soft_delete()
        handler = Mock()
        handler._read_body.return_value = b'{"progress":0.25}'
        self.routes.Handler._api_save_progress(handler, quote(self.book))
        self.assertEqual(handler._json.call_args.args[0], 409)
        self.assertEqual(self.store.load_library()["books"], {})

    def test_older_split_keys_merge_without_losing_notes(self):
        self.file.write_text(json.dumps({"books": {
            self.book: {"title": "raw"},
            quote(self.book): {"notes": [{"content": "keep"}]},
        }}))
        self.soft_delete()
        self.assertIsNone(self.store.restore_from_trash(self.book)[1])
        self.assertEqual(self.store.load_library()["books"], {
            self.book: {"title": "raw", "notes": [{"content": "keep"}]},
        })

    # ---- 旧前端 encodeURIComponent 写出的 key ---------------------------------

    def test_browser_encoded_key_is_readable_and_merged(self):
        """真实浏览器编码与 quote() 在 ()!'* 上不同，那条路径必须也能读回。"""
        book = "深入理解计算机系统（第3版）(1).txt"
        path = Path(self.store.BOOKS_DIR) / book
        path.write_text("x", encoding="utf-8")
        self.addCleanup(path.unlink)
        js_key = self.store.js_encode_key(book)
        self.assertNotEqual(js_key, quote(book))      # 差异就在这里：JS 不转义括号
        self.assertTrue(js_key.endswith("(1).txt"))   # 钉住 JS 行为的特征
        self.assertIn("%EF%BC%88", js_key)            # 全角括号两边都编码
        self.file.write_text(json.dumps({"books": {js_key: self.meta}}, ensure_ascii=False),
                             encoding="utf-8")
        self.assertEqual(self.store.get_book_meta(self.store.load_library(), book), self.meta)
        self.assertEqual(list(self.store.load_library()["books"]), [book])

    def test_legacy_key_with_literal_percent_stays_literal(self):
        """名字里本来就带 % 的文件不能被当成编码 key 吃掉。"""
        book = "a%41b.txt"
        path = Path(self.store.BOOKS_DIR) / book
        path.write_text("x", encoding="utf-8")
        self.addCleanup(path.unlink)
        self.file.write_text(json.dumps({"books": {book: {"title": "literal"}}}), encoding="utf-8")
        self.assertEqual(self.store.get_book_meta(self.store.load_library(), book),
                         {"title": "literal"})
        self.assertEqual(list(self.store.load_library()["books"]), [book])

    def test_http_reads_old_browser_key(self):
        """旧前端留下的编码 key：HTTP 层用裸名取进度/笔记必须能拿回旧值。"""
        book = "深入理解计算机系统（第3版）(1).txt"
        path = Path(self.store.BOOKS_DIR) / book
        path.write_text("x", encoding="utf-8")
        self.addCleanup(path.unlink)
        self.file.write_text(
            json.dumps({"books": {self.store.js_encode_key(book): self.meta}}, ensure_ascii=False),
            encoding="utf-8")
        handler = Mock()
        for endpoint, check in (("progress", lambda d: self.assertEqual(d["progress"], 0.62)),
                                ("notes", lambda d: self.assertEqual(
                                    [n["id"] for n in d["notes"]], ["n"]))):
            handler.reset_mock()
            self.routes.Handler._api_get(handler,
                                         ["api", "books", quote(book, safe=""), endpoint], None)
            self.assertEqual(handler._json.call_args.args[0], 200)
            check(handler._json.call_args.args[1])

    # ---- 回收站与书架的互斥不变量 -------------------------------------------

    def test_restore_survives_a_shelf_residue_record(self):
        """旧排序/Agent 工具会给回收站里的书重建 books 记录，恢复不能被它挡住。"""
        self.soft_delete()
        lib = self.store.load_library()
        lib["books"][self.book] = {"position": 3}
        self.store.save_library(lib)
        self.assertNotIn(self.book, self.store.load_library()["books"])
        self.assertIsNone(self.store.restore_from_trash(self.book)[1])
        restored = self.store.load_library()["books"][self.book]
        self.assertEqual(restored["title"], self.meta["title"])
        self.assertEqual(restored["notes"], self.meta["notes"])
        self.assertEqual(restored["progress"], self.meta["progress"])

    def test_expired_cleanup_is_not_blocked_by_a_residue_record(self):
        self.soft_delete()
        lib = self.store.load_library()
        lib["books"][self.book] = {"position": 1}
        lib["trash"][self.book]["deletedAt"] = 1
        self.store.save_library(lib)
        self.assertEqual(self.store.clean_expired_trash(), [self.book])
        self.assertFalse(self.source.exists())
        self.assertEqual(self.store.load_library()["trash"], {})

    def test_agent_tools_refuse_a_trashed_book(self):
        self.soft_delete()
        before = self.store.load_library()["books"]
        self.assertFalse(self.ai._tool_categorize_book(
            {"book_id": self.book, "category": "B"}, {})["ok"])
        self.assertFalse(self.ai._tool_create_note(
            {"book_id": self.book, "content": "x"}, {})["ok"])
        result = self.ai._tool_batch_categorize(
            {"assignments": [{"book_id": self.book, "category": "B"}]}, {})
        self.assertFalse(result["data"]["results"][0]["ok"])
        self.assertEqual(self.store.load_library()["books"], before)

    def test_reorder_refuses_trashed_ids_and_skips_them_on_first_sort(self):
        handler = Mock()
        self.soft_delete()
        handler._read_body.return_value = json.dumps({"id1": self.book, "id2": "b.txt"}).encode()
        self.routes.Handler._api_reorder_books(handler)
        self.assertEqual(handler._json.call_args.args[0], 409)
        for name in ("a.txt", "b.txt"):
            path = Path(self.store.BOOKS_DIR) / name
            path.write_text(name, encoding="utf-8")
            self.addCleanup(path.unlink)
        handler._read_body.return_value = json.dumps({"id1": "a.txt", "id2": "b.txt"}).encode()
        self.routes.Handler._api_reorder_books(handler)
        self.assertEqual(handler._json.call_args.args[0], 200)
        self.assertNotIn(self.book, self.store.load_library()["books"])

    def test_agent_note_ids_never_collide(self):
        for _ in range(3):
            self.assertTrue(self.ai._tool_create_note(
                {"book_id": self.book, "content": "same"}, {})["ok"])
        notes = self.store.load_library()["books"][self.book]["notes"]
        self.assertEqual(len({n["id"] for n in notes}), len(notes))
