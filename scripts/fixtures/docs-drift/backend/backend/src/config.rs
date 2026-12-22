//! Fixture for scripts/test-docs-drift.mjs. Not real backend code; never compiled.
// env::var("ONLY_IN_COMMENT")
use std::env;

pub const TIMEOUT_ENV: &str = "SYNC_TIMEOUT_SECS";

/// Reads `NAME`, else the file that `NAME_FILE` points to.
pub fn secret_or_env(name: &str) -> Option<String> {
    let file = format!("{name}_FILE");
    if let Ok(path) = env::var(&file) {
        return std::fs::read_to_string(path).ok();
    }
    env::var(name).ok()
}

fn env_parse<T: std::str::FromStr>(name: &str, default: T) -> T {
    env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

pub fn load() -> Config {
    let get = |k: &str| env::var(k).ok();
    for name in ["PROXY_HOST", "PROXY_PORT"] {
        let _ = env::var(name);
    }
    Config {
        database_url: secret_or_env("DATABASE_URL"),
        token: secret_or_env("ADAPTER_TOKEN"),
        key: secret_or_env("SIGNING_KEY"),
        cert: env::var("ADAPTER_CERT").ok(),
        cert_file: env::var("ADAPTER_CERT_FILE").ok(),
        port: env_parse("HTTP_LISTEN_PORT", 8080),
        timeout: env::var(TIMEOUT_ENV).ok(),
        hidden: get("SYNC_HIDDEN_LIMIT"),
        internal: get("SYNC_INTERNAL_TICKS"),
    }
}

pub fn legacy_hint() -> &'static str {
    "SYNC_OLD_MODE"
}

pub fn error_code() -> &'static str {
    "SYNC_FAILED"
}

pub fn passthrough() -> Vec<(String, String)> {
    env::vars().filter(|(k, _)| k.starts_with("SANDBOX_VAR_")).collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn t() {
        std::env::var("ONLY_IN_TEST").unwrap();
    }
}
