//! Read at most a capped UTF-16 prefix and cap the converted UTF-8 separately. The helper's job
//! memory limit also covers Windows rendering or mapping delayed clipboard data before we see it.

use super::{append_bounded, MAX_READ_BYTES};
use std::{ptr, slice, thread, time::Duration};
use windows_sys::Win32::System::{
    DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard},
    Memory::{GlobalLock, GlobalSize, GlobalUnlock},
};

pub(super) fn text() -> Option<(Vec<u8>, bool)> {
    for attempt in 0..=5 {
        // SAFETY: this thread holds the clipboard only for `opened_text`, with no owner window.
        if unsafe { OpenClipboard(ptr::null_mut()) } != 0 {
            let result = opened_text();
            unsafe { CloseClipboard() };
            return result;
        }
        if attempt != 5 { thread::sleep(Duration::from_millis(5)); }
    }
    None
}

fn opened_text() -> Option<(Vec<u8>, bool)> {
    const CF_UNICODETEXT: u32 = 13;
    // SAFETY: OpenClipboard succeeded on this thread. The returned memory remains OS-owned.
    let data = unsafe { GetClipboardData(CF_UNICODETEXT) };
    if data.is_null() { return None; }
    let len = (unsafe { GlobalSize(data) } / 2).min(MAX_READ_BYTES + 1);
    let ptr = unsafe { GlobalLock(data) }.cast::<u16>();
    if ptr.is_null() { return None; }
    // SAFETY: CF_UNICODETEXT is an aligned movable HGLOBAL; len is no larger than its size.
    let input = unsafe { slice::from_raw_parts(ptr, len) };
    let result = input.iter().position(|&u| u == 0).and_then(|end| utf8(&input[..end]));
    unsafe { GlobalUnlock(data) };
    result
}

fn utf8(input: &[u16]) -> Option<(Vec<u8>, bool)> {
    let mut bytes = Vec::new();
    let mut replaced = false;
    for ch in char::decode_utf16(input.iter().copied()) {
        let mut encoded = [0; 4];
        let ch = ch.unwrap_or_else(|_| { replaced = true; char::REPLACEMENT_CHARACTER });
        append_bounded(&mut bytes, ch.encode_utf8(&mut encoded).as_bytes()).ok()?;
    }
    Some((bytes, replaced))
}
