//! Canonical chat keys, shared by every bridge module.

/// Canonical chat key for a JID.
///
/// Live message events carry a device/agent suffix on the chat JID
/// (`12345.0:7@s.whatsapp.net`), while history-sync conversation ids do not
/// (`12345@s.whatsapp.net`). Keying the chat map on the raw string would split
/// the same conversation in two — incoming history under one key, your own
/// phone-sent messages under another. Stripping the agent (`.N`) and device
/// (`:N`) parts unifies them on `user@server`.
///
/// Limitation: this does not bridge LID (`@lid`) and phone-number
/// (`@s.whatsapp.net`) addressing for the same contact — those have different
/// servers and would need the library's LID↔PN map to merge.
pub(super) fn normalize_chat_jid(jid: &str) -> String {
    match jid.split_once('@') {
        Some((user, server)) => {
            let base = user.split([':', '.']).next().unwrap_or(user);
            format!("{base}@{server}")
        }
        None => jid.to_string(),
    }
}
