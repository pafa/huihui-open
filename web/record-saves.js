// Keep only this tab's unacknowledged edits. Read the current server copy before
// replay so an old tab cannot recreate a deleted record or undo newer answers.
import {recordSaveKey, tabUserCycle} from "./session-data.js";

export function openRecordSaves(userId) {
  const key = recordSaveKey(userId);
  const cycle = tabUserCycle(userId);
  const active = () => Boolean(cycle) && tabUserCycle(userId) === cycle;
  let edits = new Map();
  if (active()) {
    try { edits = new Map(JSON.parse(sessionStorage.getItem(key) || "[]")); } catch {}
  }
  function persist() {
    if (!active()) return false;
    try {
      if (edits.size) sessionStorage.setItem(key, JSON.stringify([...edits]));
      else sessionStorage.removeItem(key);
      return true;
    } catch { return false; }
  }
  return {
    ids: () => [...edits.keys()],
    saveId: id => edits.get(id)?.saveId,
    rejected: id => edits.get(id)?.rejected === true,
    reject(id, saveId) {
      const edit = edits.get(id);
      if (edit?.saveId !== saveId) return;
      edit.rejected = true;
      persist();
    },
    remember(record, turn) {
      if (!active()) return false;
      const edit = edits.get(record.id) || {turns:[]};
      if (turn) {
        const copy = structuredClone(turn);
        const index = edit.turns.findIndex(old => old.id === turn.id);
        if (index < 0) edit.turns.push(copy);
        else edit.turns[index] = copy;
        if (turn.reply && record.recognizedQuestion) edit.recognizedQuestion = record.recognizedQuestion;
      } else {
        edit.known = record.known;
        edit.knownUpdated = record.knownUpdated;
      }
      delete edit.rejected;
      edit.saveId = crypto.randomUUID();
      edits.set(record.id, edit);
      return persist();
    },
    forget(id) {
      edits.delete(id);
      return persist();
    },
    apply(record) {
      const edit = edits.get(record.id);
      if (!active() || !edit || !Array.isArray(edit.turns)) return false;
      let changed = false;
      if (typeof edit.known === "boolean" && edit.knownUpdated > (record.knownUpdated || 0)) {
        record.known = edit.known;
        record.knownUpdated = edit.knownUpdated;
        changed = true;
      }
      for (const pending of edit.turns) {
        const current = record.events.find(turn => turn.id === pending.id);
        if (!current) {
          record.events.push(structuredClone(pending));
          changed = true;
        } else if (!current.reply && (current.recentRequestedAt || 0) <= (pending.recentRequestedAt || 0)) {
          // At equal timestamps a server terminal result takes precedence over a stale submission.
          const newer = (pending.recentRequestedAt || 0) > (current.recentRequestedAt || 0);
          if (newer || pending.reply || (pending.error && !current.error)) {
            current.recentRequestedAt = pending.recentRequestedAt;
            current.error = pending.error || "";
            if (pending.reply) current.reply = structuredClone(pending.reply);
            changed = true;
          }
        }
      }
      if (!record.recognizedQuestion && edit.recognizedQuestion) {
        record.recognizedQuestion = edit.recognizedQuestion;
        changed = true;
      }
      return changed;
    }
  };
}
