# -*- coding: utf-8 -*-
"""导入导出层：与 PWA 端的 ZIP / JSON 备份格式完全互通。

PWA 导出结构：
  data.json = { app:'tirelog', version:2, exportedAt, tires:[...], sessions:[...],
                photos:[{id,tireId,sessionId,ts,file}] }
  photos/{id}.jpg
PWA JSON 备份：photos 元素带 data 字段（data URL，base64）。
"""
import os
import json
import uuid
import base64
import zipfile
from datetime import datetime, timezone

from db import TireDB, now_iso, today

STATUS = ["在库", "已开胎", "装车中", "待检", "报废"]


def _gen_id():
    return str(uuid.uuid4())


# ---------------- 校验（对齐 PWA sanitizeImport） ----------------
def _ok_tire(t):
    return bool(t and isinstance(t, dict) and isinstance(t.get("id"), str) and t["id"].strip())


def _ok_session(s):
    return bool(s and isinstance(s, dict) and isinstance(s.get("id"), str) and s["id"]
                and isinstance(s.get("tireId"), str) and s["tireId"])


def _normalize_tire(t):
    return {
        "id": t["id"].strip(),
        "batch": t.get("batch", "") or "",
        "model": t.get("model", "") or "",
        "status": t.get("status") if t.get("status") in STATUS else (t.get("status") or "在库"),
        "position": t.get("position", "未装配") or "未装配",
        "openedAt": t.get("openedAt", "") or "",
        "newTread": t.get("newTread") or 0,
        "rim": t.get("rim", "") or "",
        "note": t.get("note", "") or "",
        "createdAt": t.get("createdAt") or now_iso(),
        "positionLog": t.get("positionLog") or [],
    }


def _normalize_session(s):
    return {
        "id": s["id"],
        "tireId": s["tireId"],
        "date": s.get("date") or today(),
        "event": s.get("event", "") or "",
        "laps": s.get("laps"),
        "km": s.get("km"),
        "heatCycles": s.get("heatCycles") or 1,
        "pCold": s.get("pCold"),
        "pHot": s.get("pHot"),
        "tread": s.get("tread"),
        "damage": s.get("damage", "") or "",
        "damagePos": s.get("damagePos", "") or "",
        "note": s.get("note", "") or "",
        "createdAt": s.get("createdAt") or now_iso(),
        "updatedAt": s.get("updatedAt") or now_iso(),
    }


# ---------------- 导出 ----------------
def export_zip(db: TireDB, out_path):
    tires = db.get_tires()
    sessions = db.get_sessions()
    photos = db.get_photos()
    photo_meta = []
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_STORED) as z:
        for p in photos:
            name = f"photos/{p['id']}.jpg"
            fp = db.photo_path(p["id"])
            if os.path.exists(fp):
                z.write(fp, arcname=name)
                photo_meta.append({"id": p["id"], "tireId": p["tireId"],
                                   "sessionId": p.get("sessionId"), "ts": p.get("ts"), "file": name})
        data = {
            "app": "tirelog", "version": 2,
            "exportedAt": datetime.now(timezone.utc).isoformat(),
            "tires": tires, "sessions": sessions, "photos": photo_meta,
        }
        z.writestr("data.json", json.dumps(data, ensure_ascii=False))
    return len(tires), len(sessions), len(photo_meta), os.path.getsize(out_path)


def export_csv(db: TireDB, out_path):
    tires = {t["id"]: t for t in db.get_tires()}
    sessions = sorted(db.get_sessions(), key=lambda s: (s.get("tireId") or "", s.get("date") or ""))
    rows = [["胎号", "批次", "型号", "状态", "日期", "项目", "圈数", "里程km", "热循环",
             "冷胎压psi", "热胎压psi", "沟深mm", "损坏", "损坏位置", "备注"]]
    for s in sessions:
        t = tires.get(s["tireId"], {})
        rows.append([s.get("tireId", ""), t.get("batch", ""), t.get("model", ""), t.get("status", ""),
                     s.get("date", ""), s.get("event", ""), s.get("laps") or "", s.get("km") or "",
                     s.get("heatCycles") or "", s.get("pCold") or "", s.get("pHot") or "",
                     s.get("tread") or "", s.get("damage", ""), s.get("damagePos", ""), s.get("note", "")])
    with open(out_path, "w", encoding="utf-8-sig", newline="") as f:
        for r in rows:
            f.write(",".join('"' + str(v).replace('"', '""') + '"' for v in r) + "\r\n")
    return len(sessions)


# ---------------- 导入 ----------------
def _decode_data_url(s):
    """data:image/jpeg;base64,xxxx → bytes"""
    if not isinstance(s, str) or "," not in s:
        return None
    try:
        return base64.b64decode(s.split(",", 1)[1])
    except Exception:
        return None


def _write_payload(db, tires, sessions, photos_data, mode):
    """photos_data: list of (pid, tireId, sessionId, ts, bytes)"""
    existing_tire_ids = set(t["id"] for t in db.get_tires()) if mode == "merge" else set()
    existing_sess_ids = set()
    existing_photo_ids = set()
    if mode == "merge":
        existing_sess_ids = set(s["id"] for s in db.get_sessions())
        existing_photo_ids = set(p["id"] for p in db.get_photos())

    # 过滤孤儿 session：tireId 必须存在（replace：仅导入的；merge：导入的 ∪ 现有）
    imported_tire_ids = set(t["id"] for t in tires)
    valid_tire_ids = imported_tire_ids if mode == "replace" else (imported_tire_ids | existing_tire_ids)
    sessions = [s for s in sessions if s["tireId"] in valid_tire_ids]

    if mode == "replace":
        db.clear_all()

    added = {"tires": 0, "sessions": 0, "photos": 0}
    for t in tires:
        if mode == "merge" and t["id"] in existing_tire_ids:
            continue
        db.save_tire(t)
        added["tires"] += 1
    for s in sessions:
        if mode == "merge" and s["id"] in existing_sess_ids:
            continue
        db.save_session(s)
        added["sessions"] += 1
    for (pid, tid, sid, ts, data) in photos_data:
        if mode == "merge" and pid in existing_photo_ids:
            continue
        db.add_photo(pid, tid, sid, ts, data)
        added["photos"] += 1
    return added


def import_file(db: TireDB, path, mode):
    """mode: 'replace' 覆盖 / 'merge' 合并。返回 (added_dict, skipped_count)"""
    low = path.lower()
    if low.endswith(".json"):
        return _import_json(db, path, mode)
    return _import_zip(db, path, mode)


def _import_zip(db, path, mode):
    with zipfile.ZipFile(path, "r") as z:
        entry = z.getinfo("data.json") if "data.json" in z.namelist() else None
        if entry is None:
            raise ValueError("压缩包里没有 data.json")
        data = json.loads(z.read(entry).decode("utf-8"))
    if data.get("app") != "tirelog" or not isinstance(data.get("tires"), list):
        raise ValueError("不是本应用的备份文件")
    raw_tires = [_normalize_tire(t) for t in data.get("tires", []) if _ok_tire(t)]
    raw_sessions = [_normalize_session(s) for s in data.get("sessions", []) if _ok_session(s)]
    photos_data = []
    skipped = 0
    with zipfile.ZipFile(path, "r") as z:
        for p in data.get("photos", []):
            if not (isinstance(p, dict) and p.get("id")):
                skipped += 1
                continue
            fname = p.get("file") or f"photos/{p['id']}.jpg"
            if fname not in z.namelist():
                skipped += 1
                continue
            blob = z.read(fname)
            photos_data.append((p["id"], p.get("tireId"), p.get("sessionId"),
                                p.get("ts") or 0, blob))
    dropped = (len(data.get("tires", [])) - len(raw_tires)
               + len(data.get("sessions", [])) - len(raw_sessions)
               + len(data.get("photos", [])) - len(photos_data))
    added = _write_payload(db, raw_tires, raw_sessions, photos_data, mode)
    return added, dropped + skipped


def _import_json(db, path, mode):
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if data.get("app") != "tirelog" or not isinstance(data.get("tires"), list):
        raise ValueError("不是本应用的备份文件")
    raw_tires = [_normalize_tire(t) for t in data.get("tires", []) if _ok_tire(t)]
    raw_sessions = [_normalize_session(s) for s in data.get("sessions", []) if _ok_session(s)]
    photos_data = []
    for p in data.get("photos", []):
        if not (isinstance(p, dict) and p.get("data")):
            continue
        blob = _decode_data_url(p["data"])
        if not blob:
            continue
        photos_data.append((p.get("id") or _gen_id(), p.get("tireId"),
                            p.get("sessionId"), p.get("ts") or 0, blob))
    dropped = (len(data.get("tires", [])) - len(raw_tires)
               + len(data.get("sessions", [])) - len(raw_sessions))
    added = _write_payload(db, raw_tires, raw_sessions, photos_data, mode)
    return added, dropped
