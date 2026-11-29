//! The JS/OS boundary. Windows strings are UTF-16; Unix uses UTF-8 with surrogateescape:
//! each byte outside a valid UTF-8 sequence becomes an unpaired U+DC80..U+DCFF.
use std::ffi::{OsStr, OsString};

#[cfg(unix)]
pub fn to_utf16(value: &OsStr) -> Vec<u16> {
    let bytes = value.as_encoded_bytes();
    let mut units = Vec::with_capacity(bytes.len());
    for chunk in bytes.utf8_chunks() {
        units.extend(chunk.valid().encode_utf16());
        units.extend(chunk.invalid().iter().map(|&byte| 0xdc00 + u16::from(byte)));
    }
    units
}

#[cfg(windows)]
pub fn to_utf16(value: &OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    value.encode_wide().collect()
}

pub fn to_js<'s>(scope: &mut v8::HandleScope<'s>, value: &OsStr) -> Option<v8::Local<'s, v8::String>> {
    if let Some(text) = value.to_str() {
        return v8::String::new(scope, text);
    }
    v8::String::new_from_two_byte(scope, &to_utf16(value), v8::NewStringType::Normal)
}

#[cfg(windows)]
pub fn js_utf16(scope: &mut v8::HandleScope, text: v8::Local<v8::String>) -> Vec<u16> {
    let mut units = vec![0; text.length()];
    text.write(scope, &mut units, 0, v8::WriteOptions::NO_NULL_TERMINATION);
    units
}

pub fn js_utf8(scope: &mut v8::HandleScope, text: v8::Local<v8::String>, replace: bool) -> Vec<u8> {
    let options = v8::WriteOptions::NO_NULL_TERMINATION
        | if replace { v8::WriteOptions::REPLACE_INVALID_UTF8 } else { v8::WriteOptions::empty() };
    let mut bytes = Vec::with_capacity(text.utf8_length(scope));
    let len = text.write_utf8_uninit(scope, bytes.spare_capacity_mut(), None, options);
    // SAFETY: V8 initialized exactly the number of bytes returned by WriteUtf8.
    unsafe { bytes.set_len(len) };
    bytes
}

#[cfg(unix)]
pub fn from_js(scope: &mut v8::HandleScope, text: v8::Local<v8::String>) -> Option<OsString> {
    use std::os::unix::ffi::OsStringExt;

    // Without REPLACE_INVALID_UTF8, V8 spells unpaired surrogates as three-byte sequences.
    // Compact those in the surrogateescape range in place; other unpaired surrogates have no path spelling.
    let mut bytes = js_utf8(scope, text, false);
    let Err(first) = std::str::from_utf8(&bytes) else {
        return Some(OsString::from_vec(bytes));
    };
    let mut read = first.valid_up_to();
    let mut write = read;
    while read < bytes.len() {
        let byte = bytes[read];
        if byte == 0xed && bytes.get(read + 1).is_some_and(|b| (0xa0..=0xbf).contains(b)) {
            let unit = 0xd000 | (u16::from(bytes[read + 1] & 0x3f) << 6)
                | u16::from(*bytes.get(read + 2)? & 0x3f);
            if !(0xdc80..=0xdcff).contains(&unit) {
                return None;
            }
            bytes[write] = unit as u8;
            read += 3;
        } else {
            bytes[write] = byte;
            read += 1;
        }
        write += 1;
    }
    bytes.truncate(write);
    Some(OsString::from_vec(bytes))
}

#[cfg(windows)]
pub fn from_js(scope: &mut v8::HandleScope, text: v8::Local<v8::String>) -> Option<OsString> {
    use std::os::windows::ffi::OsStringExt;
    Some(OsString::from_wide(&js_utf16(scope, text)))
}
