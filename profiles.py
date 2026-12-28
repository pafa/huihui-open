"""Student-editable profile fields for owner-managed accounts."""
import unicodedata

from accounts import database


class ProfileChanged(Exception):
    """The profile was saved by another tab or device."""


def _read(db, uid):
    row = db.execute("SELECT display_name, stage, bio, avatar IS NOT NULL, version FROM profiles WHERE uid=?",
                     (uid,)).fetchone()
    name, stage, bio, has_avatar, version = row or ("", "", "", False, 0)
    return {"displayName": name, "stage": stage, "bio": bio, "hasAvatar": bool(has_avatar), "version": version}


def read(uid):
    with database() as db:
        return _read(db, uid)


def read_avatar(uid):
    with database() as db:
        row = db.execute("SELECT avatar FROM profiles WHERE uid=?", (uid,)).fetchone()
        return row[0] if row else None


def _text(data, key, label, limit):
    value = data.get(key)
    if not isinstance(value, str):
        raise ValueError(f"请检查{label}。")
    value = value.replace("\r\n", "\n").strip()
    if len(value) > limit or any(unicodedata.category(c) == "Cc" and
                                 not (key == "bio" and c == "\n") for c in value):
        raise ValueError(f"{label}最多 {limit} 个字，请检查输入。")
    return value


def save(uid, data, avatar=None):
    if set(data) - {"version", "displayName", "stage", "bio", "avatar"}:
        raise ValueError("资料中含有无法修改的字段。")
    version = data.get("version")
    if type(version) is not int or version < 0:
        raise ValueError("请重新打开个人设置。")
    name = _text(data, "displayName", "显示名称", 32)
    bio = _text(data, "bio", "个人简介", 120)
    stage = data.get("stage")
    if stage not in ("", "小学", "初中", "高中", "大学", "其他"):
        raise ValueError("请选择列表中的学段。")
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT OR IGNORE INTO profiles(uid) VALUES(?)", (uid,))
        changed = db.execute("UPDATE profiles SET display_name=?,stage=?,bio=?,version=version+1 "
                             "WHERE uid=? AND version=?", (name, stage, bio, uid, version))
        if not changed.rowcount:
            raise ProfileChanged()
        if "avatar" in data:
            db.execute("UPDATE profiles SET avatar=? WHERE uid=?", (avatar, uid))
        return _read(db, uid)
