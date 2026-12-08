//! Native HTTP boundary: real identity signatures, never a renderer-supplied token.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

fn input(body: Option<&str>) -> HostRequest {
    HostRequest {
        url: "HTTPS://API.Example.test:443/a/../v1/metrics?batch=one".into(),
        method: "POST".into(),
        headers: BTreeMap::new(),
        body: body.map(str::to_owned),
        timeout_ms: None,
        auth: Some(HostAuth::Nip98),
    }
}

fn event(headers: &HeaderMap) -> nostr::event::Event {
    let header = headers.get(reqwest::header::AUTHORIZATION).unwrap();
    assert!(header.is_sensitive());
    serde_json::from_slice(
        &STANDARD
            .decode(header.to_str().unwrap().strip_prefix("Nostr ").unwrap())
            .unwrap(),
    )
    .unwrap()
}

fn tag(event: &nostr::event::Event, name: &str) -> Option<String> {
    event.tags.iter().find_map(|tag| {
        let values = tag.as_slice();
        (values.first().map(String::as_str) == Some(name)).then(|| values[1].clone())
    })
}

#[tokio::test]
async fn nip98_binds_the_final_url_method_and_body_including_empty_and_absent() {
    let identity = IdentityHost::fixture();
    let signer = identity.viewer().await.unwrap();
    for body in [Some("{\"text\":\"héllo 🎉\"}\n"), Some(""), None] {
        let input = input(body);
        let validated = validate_request(&input).unwrap();
        let before = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let outgoing = plugin_request_builder(&identity, input, validated, DEADLINE, true)
            .await
            .unwrap()
            .build()
            .unwrap();
        let after = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        assert_eq!(
            outgoing.url().as_str(),
            "https://api.example.test/v1/metrics?batch=one"
        );
        let event = event(outgoing.headers());
        event.verify().unwrap();
        assert_eq!(event.kind.as_u16(), 27235);
        assert_eq!(event.pubkey.to_hex(), signer);
        assert!(event.content.is_empty());
        assert!((before..=after).contains(&event.created_at.as_secs()));
        assert_eq!(tag(&event, "u").as_deref(), Some(outgoing.url().as_str()));
        assert_eq!(
            tag(&event, "method").as_deref(),
            Some(outgoing.method().as_str())
        );
        let bytes = outgoing
            .body()
            .and_then(reqwest::Body::as_bytes)
            .unwrap_or_default();
        assert_eq!(bytes, body.unwrap_or_default().as_bytes());
        assert_eq!(
            tag(&event, "payload"),
            Some(format!("{:x}", Sha256::digest(bytes)))
        );
        assert!(tag(&event, "nonce").is_some());
    }
}

#[tokio::test]
async fn unsigned_calls_do_not_need_a_signing_identity_and_signed_calls_fail_closed() {
    let identity = IdentityHost::fixture_without_key(false);
    let mut unsigned = input(Some("{}"));
    unsigned.auth = None;
    unsigned
        .headers
        .insert("Authorization".into(), "Bearer caller".into());
    let validated = validate_request(&unsigned).unwrap();
    let outgoing = plugin_request_builder(&identity, unsigned, validated, DEADLINE, false)
        .await
        .unwrap()
        .build()
        .unwrap();
    assert_eq!(
        outgoing.headers()[reqwest::header::AUTHORIZATION],
        "Bearer caller"
    );
    let signed = input(Some("{}"));
    let validated = validate_request(&signed).unwrap();
    assert!(
        plugin_request_builder(&identity, signed, validated, DEADLINE, false)
            .await
            .is_err()
    );
    let mut fragment = input(None);
    fragment.url.push_str("#not-on-the-wire");
    assert!(validate_request(&fragment).is_err());
}

#[tokio::test]
async fn nip98_signature_matches_bytes_received_over_verified_tls() {
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let cert = rcgen::generate_simple_self_signed(vec!["api.example.test".into()]).unwrap();
    let root = reqwest::Certificate::from_der(cert.cert.der()).unwrap();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
        vec![cert.cert.der().clone()],
        rustls::pki_types::PrivateKeyDer::Pkcs8(cert.signing_key.serialize_der().into()),
    )
    .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut tls = acceptor.accept(tcp).await.unwrap();
        let mut buffer = Vec::new();
        let mut chunk = [0; 4096];
        let split = loop {
            let n = tls.read(&mut chunk).await.unwrap();
            assert_ne!(n, 0);
            buffer.extend_from_slice(&chunk[..n]);
            if let Some(at) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                break at;
            }
        };
        let head = String::from_utf8(buffer[..split].to_vec()).unwrap();
        let length: usize = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse().unwrap())
            })
            .unwrap();
        while buffer.len() < split + 4 + length {
            let n = tls.read(&mut chunk).await.unwrap();
            assert_ne!(n, 0);
            buffer.extend_from_slice(&chunk[..n]);
        }
        tls.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nOK")
            .await
            .unwrap();
        (head, buffer[split + 4..].to_vec())
    });
    let mut input = input(Some("{\"value\":\"é 🎉\"}\n"));
    input.url = format!(
        "https://api.example.test:{}/v1/metrics?batch=one",
        address.port()
    );
    let validated = validate_request(&input).unwrap();
    let identity = IdentityHost::fixture();
    let request = plugin_request_builder(&identity, input, validated, DEADLINE, true)
        .await
        .unwrap()
        .build()
        .unwrap();
    let expected_url = request.url().to_string();
    // Test-only CA and resolver; TLS verification stays enabled. Execute the actual
    // production-built HTTP request, without weakening the production client.
    let transport = reqwest::Client::builder()
        .no_proxy()
        .add_root_certificate(root)
        .resolve("api.example.test", address)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    assert_eq!(transport.execute(request).await.unwrap().status(), 200);
    let (head, body) = server.await.unwrap();
    assert!(head.starts_with("POST /v1/metrics?batch=one HTTP/1.1\r\n"));
    let authorization = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("authorization")
                .then(|| value.trim())
        })
        .unwrap();
    let event: nostr::event::Event = serde_json::from_slice(
        &STANDARD
            .decode(authorization.strip_prefix("Nostr ").unwrap())
            .unwrap(),
    )
    .unwrap();
    event.verify().unwrap();
    assert_eq!(tag(&event, "u"), Some(expected_url));
    assert_eq!(tag(&event, "method").as_deref(), Some("POST"));
    assert_eq!(body, "{\"value\":\"é 🎉\"}\n".as_bytes());
    assert_eq!(
        tag(&event, "payload"),
        Some(format!("{:x}", Sha256::digest(&body)))
    );
}
