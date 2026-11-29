//! Read X11 selections in the supervised helper. Limit each server reply as well as the assembled
//! INCR transfer; neither a large property nor an advertised INCR length controls an allocation.

use super::{append_bounded, Selection, MAX_READ_BYTES};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{AtomEnum, ConnectionExt, CreateWindowAux, EventMask, Property, WindowClass};
use x11rb::protocol::Event;

pub(super) fn text(selection: Selection) -> Option<Vec<u8>> {
    let (conn, screen) = x11rb::connect(None).ok()?;
    let window = conn.generate_id().ok()?;
    conn.create_window(
        x11rb::COPY_DEPTH_FROM_PARENT, window, conn.setup().roots[screen].root,
        0, 0, 1, 1, 0, WindowClass::INPUT_ONLY, 0,
        &CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE),
    ).ok()?.check().ok()?;
    let atom = |name: &[u8]| Some(conn.intern_atom(false, name).ok()?.reply().ok()?.atom);
    let selection = match selection {
        Selection::Clipboard => atom(b"CLIPBOARD")?,
        Selection::Primary => AtomEnum::PRIMARY.into(),
    };
    let property = atom(b"EDWIN_CLIPBOARD")?;
    let incr = atom(b"INCR")?;
    let utf8 = atom(b"UTF8_STRING")?;
    let latin1 = AtomEnum::STRING.into();
    for target in [utf8, atom(b"text/plain;charset=utf-8")?, atom(b"text/plain;charset=UTF-8")?,
        latin1, atom(b"TEXT")?, atom(b"text/plain")?] {
        conn.convert_selection(window, selection, target, property, x11rb::CURRENT_TIME).ok()?.check().ok()?;
        let notify = loop {
            if let Event::SelectionNotify(e) = conn.wait_for_event().ok()? {
                if e.requestor == window && e.selection == selection && e.target == target { break e; }
            }
        };
        if notify.property != property { continue; }
        let get = |remaining: usize| {
            // X11 lengths are in 32-bit units. Check for truncation and for up to three extra bytes.
            let reply = conn.get_property(true, window, property, AtomEnum::ANY, 0,
                remaining.div_ceil(4).max(1) as u32).ok()?.reply().ok()?;
            (reply.bytes_after == 0 && reply.value.len() <= remaining.max(4)).then_some(reply)
        };
        let reply = get(MAX_READ_BYTES)?;
        if reply.type_ != incr {
            if reply.format != 8 || ![target, utf8, latin1].contains(&reply.type_) { continue; }
            return if reply.type_ == latin1 { latin1_bytes(&reply.value) } else { Some(reply.value) };
        }
        // xclip uses an empty 32-bit INCR property rather than a lower bound.
        let mut sizes = reply.value32()?;
        if sizes.next().is_some_and(|size| size as usize > MAX_READ_BYTES) || sizes.next().is_some() {
            return None;
        }
        let mut raw_bytes = 0;
        let mut bytes = Vec::new();
        while let Some(event) = conn.wait_for_event().ok() {
            let Event::PropertyNotify(e) = event else { continue };
            if e.window != window || e.atom != property || e.state != Property::NEW_VALUE { continue; }
            let remaining = MAX_READ_BYTES - raw_bytes;
            let reply = get(remaining)?;
            if reply.format != 8 || ![target, utf8, latin1].contains(&reply.type_)
                || reply.value.len() > remaining { return None; }
            if reply.value.is_empty() { return Some(bytes); }
            raw_bytes += reply.value.len();
            if reply.type_ == latin1 { append_latin1(&mut bytes, &reply.value)?; }
            else { append_bounded(&mut bytes, &reply.value).ok()?; }
        }
        return None;
    }
    None
}

fn latin1_bytes(data: &[u8]) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    append_latin1(&mut bytes, data)?;
    Some(bytes)
}

fn append_latin1(out: &mut Vec<u8>, data: &[u8]) -> Option<()> {
    for &byte in data {
        let mut encoded = [0; 2];
        append_bounded(out, char::from(byte).encode_utf8(&mut encoded).as_bytes()).ok()?;
    }
    Some(())
}
