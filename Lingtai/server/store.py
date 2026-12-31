# -*- coding: utf-8 -*-
"""数据层: 图书馆 / 回收站 / 笔记 / 进度存储, 以及书籍文本提取等工具函数。"""
import os
import sys
import json
import time
import re
import html as html_mod
import zipfile
import urllib.parse
import tempfile
from threading import RLock

from .constants import *
from . import textcache

__all__ = [
    "LibraryError", "move_to_trash", "load_library", "save_library", "load_ai_config", "save_ai_config",
    "scan_books", "_format_size", "book_path", "get_all_categories",
    "TRASH_RETENTION_SECONDS", "clean_expired_trash", "restore_from_trash",
    "permanently_delete_from_trash", "extract_book_text", "get_book_meta",
    "read_book_text", "pdf_extract_backend",
    "js_encode_key", "legacy_keys_for", "decode_book_key",
]

# --------------------------------------------------------------------------- #
#  数据层
# --------------------------------------------------------------------------- #
class LibraryError(ValueError):
    """Invalid or stale shelf. A write must never treat this as an empty shelf."""


class _Shelf(dict):
    # This attribute stays out of the persisted JSON and API response.
    source = None


_shelf_lock = RLock()


# --------------------------------------------------------------------------- #
#  历史 key: 前端曾用 JS 的 encodeURIComponent 写 library.json 的 key
# --------------------------------------------------------------------------- #
# encodeURIComponent 不转义 ! ' ( ) *，而 urllib.parse.quote 会把它们编成
# %21 %27 %28 %29 %2A。旧前端用前者，旧后端 download_book 用后者，于是同一
# 本书可能留下两种编码的 key。早先只按 quote() 比对，书名里带括号的书
# （例如「深入理解计算机系统（第3版）(1).txt」）的旧 key 既不会被合并、
# 也读不到，升级后笔记和阅读进度在界面上消失。
_JS_SAFE = "!~*'()"


def js_encode_key(name):
    """与浏览器 encodeURIComponent 一致的编码。"""
    return urllib.parse.quote(name, safe=_JS_SAFE)


def legacy_keys_for(book_id):
    """一本书可能对应的历史 key（JS 风格与 Python 风格，去重保序）。"""
    keys = [js_encode_key(book_id), urllib.parse.quote(book_id)]
    return [k for k in dict.fromkeys(keys) if k != book_id]


def decode_book_key(key):
    """把历史 key 还原成书名；不像「编码过的文件名」就返回 None。

    判据是「按 JS 风格或 Python 风格编回去正好等于原 key」。这样既能认
    encodeURIComponent 写出的 key，也不会把真实文件名里带 % 的
    （例如 a%41b.txt）误判成编码。调用方仍需确认还原出的名字确实是书名。
    """
    if "%" not in key:
        return None
    try:
        name = urllib.parse.unquote(key, errors="strict")
    except (UnicodeError, ValueError):
        return None
    if (not name or name == key or "\x00" in name
            or os.path.basename(name) != name
            or key not in (js_encode_key(name), urllib.parse.quote(name))):
        return None
    return name


def _validate(data):
    if not isinstance(data, dict):
        raise LibraryError("书架格式异常，请先备份并检查 library.json")
    for key in ("books", "trash"):
        items = data.setdefault(key, {})
        if not isinstance(items, dict) or not all(isinstance(v, dict) for v in items.values()):
            raise LibraryError("书架记录损坏，请先备份并检查 library.json")
    return data


def _normalize_book_keys(books):
    # Older clients wrote URL-encoded keys (JS encodeURIComponent or Python quote).
    # Only fold an alias when the matching raw file exists and a distinct literal
    # filename does not.
    for key in list(books):
        name = decode_book_key(key)
        if name is None:
            continue
        if (not os.path.isfile(os.path.join(BOOKS_DIR, name))
                or os.path.exists(os.path.join(BOOKS_DIR, key))):
            continue
        current = books.get(name, {})
        old = books[key]
        if any(current[k] != old[k] for k in current.keys() & old.keys()):
            continue  # conflicting records need human review
        books[name] = {**old, **current}
        del books[key]


# 回收站里的书不该留在 books 里；但历史 bug 会让写入方给它们补回这些字段。
# 只有「整条记录都只是这些簿记字段」时才算残留、可以安全并回回收站元数据；
# 记录里有 title/progress/notes 之外的实质内容时保持原样，交人工核对。
_TRASH_RESIDUE_KEYS = {"position", "category", "notes"}


def _reconcile_trash(shelf):
    """不变量：回收站里的书不能在 books 里留记录。

    历史上一处排序初始化和几个 Agent 工具会给已删除的书重建 books 记录，
    后果是恢复时报「书架已有同名记录」、过期清理和永久删除都永远失败。
    这里把这类残留并入回收站元数据后移除；写入侧另有拒绝。
    内容是实质记录（带标题/进度等）时不自动处理 —— 那种冲突必须人工判断。
    """
    books, trash = shelf["books"], shelf["trash"]
    for bid in list(trash):
        residue = books.get(bid)
        if not isinstance(residue, dict) or set(residue) - _TRASH_RESIDUE_KEYS:
            continue
        books.pop(bid, None)
        if not residue:
            continue
        info = trash[bid]
        meta = info.get("metadata")
        if not isinstance(meta, dict):
            meta = {k: v for k, v in info.items()
                    if k not in ("path", "deletedAt", "originalCategory", "fileIdentity")}
            info["metadata"] = meta
        for k, v in residue.items():
            if k == "notes" and isinstance(v, list) and isinstance(meta.get("notes"), list):
                known = {n.get("id") for n in meta["notes"] if isinstance(n, dict)}
                meta["notes"].extend(n for n in v
                                     if isinstance(n, dict) and n.get("id") not in known)
            elif k not in meta:
                meta[k] = v


def load_library():
    with _shelf_lock:
        try:
            with open(LIBRARY_FILE, "rb") as f:
                raw = f.read()
        except FileNotFoundError:
            return _Shelf(books={}, trash={})
        try:
            shelf = _Shelf(_validate(json.loads(raw)))
        except (UnicodeError, json.JSONDecodeError) as exc:
            raise LibraryError("书架文件无法读取，请先备份并检查 library.json") from exc
        _normalize_book_keys(shelf["books"])
        _reconcile_trash(shelf)
        shelf.source = raw
        return shelf


def save_library(data):
    with _shelf_lock:
        current = load_library()
        if isinstance(data, _Shelf) and current.source != data.source:
            raise LibraryError("书架已有更新，请刷新后重试")
        raw = json.dumps(_validate(data), ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
        fd, temp = tempfile.mkstemp(dir=os.path.dirname(LIBRARY_FILE), prefix=".shelf-", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            os.replace(temp, LIBRARY_FILE)
        finally:
            if os.path.exists(temp):
                os.unlink(temp)
        if isinstance(data, _Shelf):
            data.source = raw


def load_ai_config():
    if not os.path.exists(AI_CONFIG_FILE):
        return {"api_key": "", "endpoint": "", "model": ""}
    try:
        with open(AI_CONFIG_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"api_key": "", "endpoint": "", "model": ""}


def save_ai_config(cfg):
    tmp = AI_CONFIG_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    os.replace(tmp, AI_CONFIG_FILE)


def scan_books():
    result = []
    if not os.path.isdir(BOOKS_DIR):
        return result
    for name in sorted(os.listdir(BOOKS_DIR), key=str.lower):
        full = os.path.join(BOOKS_DIR, name)
        if os.path.isdir(full):
            continue
        ext = os.path.splitext(name)[1].lower()
        if ext not in SUPPORTED_EXT:
            continue
        st = os.stat(full)
        result.append({
            "id": name, "name": name, "ext": ext,
            "format": SUPPORTED_EXT[ext], "size": st.st_size, "mtime": int(st.st_mtime),
        })
    return result


def _format_size(n):
    if n < 1024:
        return "{} B".format(n)
    elif n < 1024 * 1024:
        return "{:.1f} KB".format(n / 1024)
    else:
        return "{:.1f} MB".format(n / (1024 * 1024))


def book_path(book_id):
    """安全获取书籍路径 (沙箱验证: 防止目录遍历)"""
    name = urllib.parse.unquote(book_id)
    name = os.path.basename(name)
    if not name:
        return None
    full = os.path.join(BOOKS_DIR, name)
    full = os.path.abspath(full)
    if not validate_sandbox_path(full):
        return None
    if not os.path.isfile(full):
        return None
    return full


def get_book_meta(lib, book_id):
    """取一本书的元数据, 兼容历史上被写坏成 URL 编码的 key。

    download_book 曾经用 urllib.parse.quote(fname) 当 library.json 的 key,
    旧前端用 encodeURIComponent 也写过 key（两者对 ! ' ( ) * 的处理不同）,
    而 scan_books() 返回的 id 是裸文件名 —— 于是中文/空格/带括号书名的 meta
    查不到, 标题静默退化成文件名、笔记和进度读回来是空的。这里两种编码都兜,
    让已经写坏的历史条目也能恢复, 不需要写迁移脚本。
    """
    books = lib.get("books", {})
    meta = books.get(book_id)
    if meta is None:
        # 传进来的可能本身就是历史编码 key（旧客户端缓存的 id），先还原成书名。
        name = decode_book_key(book_id)
        if name is not None:
            meta = books.get(name)
    if meta is None:
        for alias in legacy_keys_for(book_id):
            meta = books.get(alias)
            if meta is not None:
                break
    return meta or {}


def get_all_categories():
    """从 library.json 收集所有分类"""
    lib = load_library()
    cats = lib.get("categories", [])
    # 也扫描书籍自定义分类
    for meta in lib.get("books", {}).values():
        c = meta.get("category")
        if c and c not in cats:
            cats.append(c)
    return sorted(cats)


# --------------------------------------------------------------------------- #
#  回收站 (trash)
# --------------------------------------------------------------------------- #
TRASH_RETENTION_SECONDS = 30 * 86400  # 回收站保留 30 天


def _identity(path):
    st = os.stat(path)
    return [st.st_size, st.st_mtime_ns]


def move_to_trash(full):
    """One path for the UI and the agent. Keep all metadata, including notes."""
    bid = os.path.basename(full)
    with _shelf_lock:
        lib = load_library()
        books, trash = lib["books"], lib["trash"]
        if bid in trash:
            return trash[bid]
        for alias in legacy_keys_for(bid):
            if alias in books and not os.path.isfile(os.path.join(BOOKS_DIR, alias)):
                raise LibraryError("同一本书有冲突的历史记录，请先核对 library.json")
        meta = books.pop(bid, {})
        info = {
            "title": meta.get("title", bid), "originalCategory": meta.get("category", ""),
            "deletedAt": int(time.time()), "path": full, "metadata": meta,
            "fileIdentity": _identity(full),
        }
        trash[bid] = info
        save_library(lib)
        return info


def _remove_trashed(book_id, info, *, automatic=False):
    """Only detach the entry once its own file is definitely gone.

    "Gone" has two shapes, and both must be allowed to converge:
      1. the file was still there and we just removed it;
      2. the file was already missing — a previous attempt removed it but the
         index write failed. Before, this was treated as "not removable", so the
         entry stayed in trash forever while its file no longer existed: the
         expired sweep always returned [] and permanent delete always said
         "已保留".

    Case 2 is only accepted when the entry really points at BOOKS_DIR/<id>:
    a missing file behind a foreign path may just be the user moving the book
    elsewhere, which needs a human decision. A file that is still there with a
    different identity was replaced by the user — never treated as deleted.
    """
    if ("\x00" in book_id or os.path.basename(book_id) != book_id
            or os.path.splitext(book_id)[1].lower() not in SUPPORTED_EXT):
        return False
    path = os.path.join(BOOKS_DIR, book_id)
    if info.get("path") != path or os.path.islink(path):
        return False
    expected = info.get("fileIdentity")
    if not os.path.isfile(path):
        # 文件已经不在了，但条目确实指向这个位置 —— 视为已删除，允许摘条目。
        # identity 缺失（旧条目）也接受：文件已不在原位置，identity 无从核对，
        # 而条目已过保留期，再卡着只会让它永远留在回收站里删不掉。
        return True
    if automatic and expected is None:
        return False  # legacy entries require a manual decision
    if expected is not None and expected != _identity(path):
        return False  # 同名但已被换成别的文件，不能当删除处理
    try:
        os.remove(path)
    except OSError:
        return False
    return True


def clean_expired_trash():
    with _shelf_lock:
        lib = load_library()
        trash = lib["trash"]
        now = int(time.time())
        expired = []
        for bid, info in list(trash.items()):
            deleted = info.get("deletedAt")
            if type(deleted) not in (int, float) or not 0 < deleted < now - TRASH_RETENTION_SECONDS:
                continue
            if bid in lib["books"]:
                continue
            if _remove_trashed(bid, info, automatic=True):
                trash.pop(bid)
                expired.append(bid)
        if expired:
            save_library(lib)
        return expired


def restore_from_trash(book_id):
    with _shelf_lock:
        lib = load_library()
        info = lib["trash"].get(book_id)
        if info is None:
            return None, "not in trash"
        if book_id in lib["books"]:
            return None, "书架已有同名记录，请先核对"
        path = os.path.join(BOOKS_DIR, book_id)
        if os.path.basename(book_id) != book_id or not os.path.isfile(path):
            return None, "找不到原书文件，请先恢复文件"
        # 删除路径用 fileIdentity 防误删，恢复路径也必须核对：否则删书后把同名
        # 文件换成别的内容，恢复会把旧笔记/旧进度挂到另一份文件上。
        # identity 缺失是旧条目，保持原有兼容行为。
        expected = info.get("fileIdentity")
        if expected is not None:
            try:
                current = _identity(path)
            except OSError:
                current = None
            if current != expected:
                return None, ("原书文件已被替换或改动，为避免把旧笔记和进度挂到别的文件上，"
                              "已拒绝恢复；请确认该文件确实是原来那本，再手动处理")
        meta = info.get("metadata")
        if meta is None:
            # Older entries only kept some fields. Restore every field available.
            meta = {k: v for k, v in info.items()
                    if k not in ("path", "deletedAt", "originalCategory", "fileIdentity")}
            meta.setdefault("category", info.get("originalCategory", ""))
            meta.setdefault("progress", 0)
        if not isinstance(meta, dict):
            return None, "回收站记录格式异常"
        lib["books"][book_id] = meta
        lib["trash"].pop(book_id)
        save_library(lib)
        return info, None


def permanently_delete_from_trash(book_id):
    with _shelf_lock:
        lib = load_library()
        info = lib["trash"].get(book_id)
        if info is None:
            return None, "not in trash"
        if book_id in lib["books"] or not _remove_trashed(book_id, info):
            return None, "书籍状态已变化或无法删除，回收站记录已保留"
        lib["trash"].pop(book_id)
        save_library(lib)
        return info, None


# --------------------------------------------------------------------------- #
#  书籍文本提取 (供 AI 读取 / 分页)
# --------------------------------------------------------------------------- #
def _text_from_txt(path):
    with open(path, "rb") as f:
        raw = f.read()
    text = raw.decode("utf-8", errors="replace")
    # 粗探: 替换符密度高说明不是 UTF-8, 试 GBK
    if "\ufffd" in text:
        try:
            text = raw.decode("gbk", errors="replace")
        except Exception:
            pass
    return text


def _text_from_epub(path):
    with zipfile.ZipFile(path) as z:
        html_files = sorted([f for f in z.namelist()
                             if f.endswith(('.html', '.xhtml', '.htm'))])
        parts = []
        # 原来只取前 30 个 html —— 长书会被腰斩, 加了分页之后这个上限会
        # 变成新的瓶颈(读到一半就没有了)。读几百个小文件很便宜, 放宽到 300。
        for f in html_files[:300]:
            try:
                content = z.read(f).decode("utf-8", errors="replace")
                clean = re.sub(r'<[^>]+>', ' ', content)
                clean = html_mod.unescape(clean)
                clean = re.sub(r'\s+', ' ', clean).strip()
                if clean:
                    parts.append(clean)
            except Exception:
                continue
        return "\n\n".join(parts)


def _text_from_fb2(path):
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        content = f.read()
    clean = re.sub(r'<[^>]+>', ' ', content)
    return html_mod.unescape(clean)


def _text_from_pdf_pymupdf(path):
    """用 PyMuPDF 抽 PDF 全文。没装 / 抽失败都返回 None。

    设 LINGTAI_NO_FITZ=1 可强制跳过这一层, 用来验证"没装 PyMuPDF"时的回退路径。

    这一层不是可有可无的: pdf.js 抽中文 PDF 会丢掉几乎全部汉字 —— 实测
    《大语言模型》第 2 页, pdf.js 得 207 字符且无中文, PyMuPDF 得 1063 字符
    且完整可读。所以对中文书来说 PyMuPDF 是唯一靠谱的抽取器, pdf.js 只适合
    纯拉丁文的 PDF。
    """
    if os.environ.get("LINGTAI_NO_FITZ"):
        return None
    fitz = None
    for mod in ("pymupdf", "fitz"):   # 新版改名为 pymupdf, fitz 是兼容旧名
        try:
            fitz = __import__(mod)
            break
        except Exception:
            continue
    if fitz is None:
        return None
    try:
        doc = fitz.open(path)
        try:
            parts = []
            for i, page in enumerate(doc, 1):
                parts.append("\n\n[第 {} 页]\n".format(i))
                parts.append(page.get_text("text"))
            return "".join(parts)
        finally:
            doc.close()
    except Exception as e:
        sys.stderr.write("[text] PyMuPDF 抽取失败 {}: {}\n".format(path, e))
        return None




def pdf_extract_backend():
    """后端能用的 PDF 抽取器名字; 没有可用返回空串。

    这个值决定前端要不要出动 pdf.js。必须挡住: pdf.js 抽中文 PDF 会丢掉
    几乎全部汉字(实测《大语言模型》第 2 页只得 207 字符且无中文), 而缓存是
    "先写先赢"的 —— 一旦这份残缺正文落进缓存, PyMuPDF 就再也轮不上了。
    """
    if os.environ.get("LINGTAI_NO_FITZ"):
        return ""
    for mod in ("pymupdf", "fitz"):
        try:
            __import__(mod)
            return "pymupdf"
        except Exception:
            continue
    return ""


def _raw_book_text(path, fmt, book_id=None):
    """拿整本书的纯文本。返回 (text 或 None, 来源标签)。

    PDF 是分层的: 缓存 -> PyMuPDF -> 交给前端。前两层都拿不到时返回
    "need_client", 由上层请前端用 pdf.js 抽一次再回传。
    """
    bid = book_id or os.path.basename(path)

    if fmt == "pdf":
        # L0 缓存: 前端 pdf.js 抽过的, 或上次 PyMuPDF 抽过的
        text, _meta = textcache.read_cached_text(bid, path)
        if text is not None:
            return text, "cache"
        # L1 PyMuPDF (装了才走)
        text = _text_from_pdf_pymupdf(path)
        if text:
            textcache.write_cached_text(bid, path, text, "pymupdf")
            return text, "pymupdf"
        # 都没有 —— 需要前端出手
        return None, "need_client"

    try:
        if fmt == "txt":
            return _text_from_txt(path), "txt"
        if fmt == "epub":
            return _text_from_epub(path), "epub"
        if fmt == "fb2":
            return _text_from_fb2(path), "fb2"
    except Exception as e:
        sys.stderr.write("[text] 提取失败 {} ({}): {}\n".format(path, fmt, e))
        return None, "error"
    return None, "unsupported"


def extract_book_text(path, fmt, max_chars=8000, offset=0, book_id=None):
    """提取书籍文本, 返回切片后的字符串。

    向后兼容: 老的 extract_book_text(path, fmt) 行为不变。
    需要分页信息(总长 / 是否还有更多 / 来源)请用 read_book_text()。
    """
    text, _src = _raw_book_text(path, fmt, book_id)
    if not text:
        return ""
    if max_chars is None:
        return text[offset:]
    return text[offset:offset + max_chars]


def read_book_text(book_id, path, fmt, offset=0, limit=None, page=None):
    """给 AI 工具用的读取入口, 带分页信息。

    page 是 1 基页码, 优先于 offset —— 让模型能说"读第 30 页"。
    """
    try:
        limit = int(limit) if limit else TEXT_DEFAULT_CHARS
    except (TypeError, ValueError):
        limit = TEXT_DEFAULT_CHARS
    limit = max(1, min(limit, TEXT_MAX_CHARS))

    text, source = _raw_book_text(path, fmt, book_id)
    meta = textcache.read_cached_meta(book_id) or {}

    if text is None:
        return {"ok": False, "status": source, "content": "",
                "totalChars": 0, "source": source}

    total = len(text)
    if page is not None:
        offsets = meta.get("pageOffsets") or []
        try:
            p = int(page)
            if 1 <= p <= len(offsets):
                offset = offsets[p - 1]
        except (TypeError, ValueError):
            pass
    try:
        offset = max(0, int(offset))
    except (TypeError, ValueError):
        offset = 0

    chunk = text[offset:offset + limit]
    end = offset + len(chunk)
    has_more = end < total
    return {
        "ok": True,
        "status": "ok",
        "content": chunk,
        "totalChars": total,
        "offset": offset,
        "length": len(chunk),
        "hasMore": has_more,
        "nextOffset": end if has_more else None,
        "source": source,
        "pageCount": meta.get("pageCount"),
    }
