use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::WebviewWindow;

const PROOF_CONTEXT: &[u8] = b"kurocat websocket v2:";

#[tauri::command]
pub fn multiplayer_connection_proof(
    window: WebviewWindow,
    server_key: String,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("connection_failed".into());
    }
    let mut key = [0; 32];
    hex::decode_to_slice(server_key.trim(), &mut key).map_err(|_| "invalid_server_key")?;
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "connection_failed")?
        .as_secs();
    let mut nonce = [0; 16];
    getrandom::getrandom(&mut nonce).map_err(|_| "connection_failed")?;
    Ok(connection_proof(&key, timestamp, &nonce))
}

fn connection_proof(key: &[u8; 32], timestamp: u64, nonce: &[u8; 16]) -> String {
    let claims = format!("{timestamp}.{}", hex::encode(nonce));
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("32-byte HMAC key");
    mac.update(PROOF_CONTEXT);
    mac.update(claims.as_bytes());
    format!("auth.{claims}.{}", hex::encode(mac.finalize().into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::connection_proof;

    #[test]
    fn proof_matches_the_server_protocol_vector() {
        assert_eq!(
            connection_proof(&[0xab; 32], 1_700_000_000, &[0xcd; 16]),
            "auth.1700000000.cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd.11aada62b2927c6771d8133ce828fe02c69649e614f9bc25b52b1a33c71dde2a",
        );
    }
}
