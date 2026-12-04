//! Separate credentials for packaged Claude reviews. The webview can check
//! presence and replace the credential. Only the contained review gets it.
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

pub(crate) const SECRET: &str = "claude-review-oauth-token";
pub(crate) const HOME: &str = "claude-code-review-home";
const ENV: &str = "CLAUDE_CODE_OAUTH_TOKEN";
const UNAVAILABLE: &str = "Claude review credentials need a configured macOS build";

fn enabled() -> bool {
    cfg!(all(target_os = "macos", buzz_claude_auth_module))
}

#[tauri::command]
pub(crate) async fn claude_review_credential_status() -> Result<bool, String> {
    if !enabled() {
        return Ok(false);
    }
    on_disk(|| Ok(store::read(&crate::private_folder::location(HOME)?)?.is_some())).await
}

#[tauri::command]
pub(crate) async fn claude_review_credential_set(value: String) -> Result<(), String> {
    let value = Zeroizing::new(value);
    if !enabled() {
        return Err(UNAVAILABLE.into());
    }
    on_disk(move || {
        let value = value.trim();
        store::validate(value)?;
        store::save(&crate::private_folder::make(HOME)?, value)
    })
    .await
}

async fn on_disk<T: Send + 'static>(
    action: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|_| "Claude review credentials are unavailable".to_owned())?
}

/// The host builds this from the resolved launch, after validating the bundled
/// process and the containment request.
#[derive(Clone, Copy)]
pub(crate) struct Launch<'a> {
    pub(crate) bundled: bool,
    pub(crate) protected_claude: bool,
    pub(crate) agent: bool,
    pub(crate) config_home: Option<&'a str>,
}

impl Launch<'_> {
    fn check(&self, home: &Path) -> Result<(), String> {
        if self.bundled
            && self.protected_claude
            && !self.agent
            && self.config_home.map(Path::new) == Some(home)
        {
            Ok(())
        } else {
            Err("That secret is only available to a Claude review".into())
        }
    }
}

pub(crate) async fn grant(
    command: &mut tokio::process::Command,
    launch: Launch<'_>,
) -> Result<(), String> {
    if !enabled() {
        return Err(UNAVAILABLE.into());
    }
    let home = crate::private_folder::location(HOME)?;
    grant_at(command, launch, home).await
}

async fn grant_at(
    command: &mut tokio::process::Command,
    launch: Launch<'_>,
    home: PathBuf,
) -> Result<(), String> {
    launch.check(&home)?;
    let token = on_disk(move || {
        store::read(&home)?.ok_or_else(|| "Claude is missing a review credential".into())
    })
    .await?;
    command.env(ENV, &*token);
    Ok(())
}

#[cfg(unix)]
mod store {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::io::{self, Read as _, Write as _};
    use std::os::unix::fs::{MetadataExt as _, OpenOptionsExt as _};

    const FILE: &str = "token";
    const INVALID: &str = "Enter a Claude OAuth token";

    pub(super) fn validate(value: &str) -> Result<(), String> {
        if value.len() <= "sk-ant-".len()
            || !value.starts_with("sk-ant-")
            || !value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(INVALID.into());
        }
        Ok(())
    }

    fn private(metadata: &fs::Metadata) -> bool {
        // SAFETY: geteuid has no preconditions.
        metadata.uid() == unsafe { libc::geteuid() } && metadata.mode() & 0o077 == 0
    }

    fn open(home: &Path) -> Result<Option<fs::File>, String> {
        match home.symlink_metadata() {
            Ok(meta) if meta.is_dir() && private(&meta) => {}
            Ok(_) => return Err("Claude's review folder must be private".into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("Could not open Claude's review folder".into()),
        }
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(home.join(FILE))
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("Could not open Claude's review credential".into()),
        };
        let meta = file
            .metadata()
            .map_err(|_| "Could not inspect Claude's review credential")?;
        if !meta.is_file() || !private(&meta) || meta.nlink() != 1 {
            return Err("Claude's review credential must be a private file".into());
        }
        Ok(Some(file))
    }

    pub(super) fn read(home: &Path) -> Result<Option<Zeroizing<String>>, String> {
        let Some(mut file) = open(home)? else {
            return Ok(None);
        };
        let mut token = Zeroizing::new(String::new());
        file.read_to_string(&mut token)
            .map_err(|_| "Could not read Claude's review credential")?;
        if token.ends_with('\n') {
            token.pop();
        }
        validate(&token)?;
        Ok(Some(token))
    }

    pub(super) fn save(home: &Path, value: &str) -> Result<(), String> {
        // Refuse unexpected files before replacing them. The atomic rename
        // leaves either the old or new one-line file for another build to read.
        open(home)?;
        let mut temp = tempfile::NamedTempFile::new_in(home)
            .map_err(|_| "Could not create Claude's review credential")?;
        writeln!(temp, "{value}").map_err(|_| "Could not save Claude's review credential")?;
        temp.persist(home.join(FILE))
            .map_err(|_| "Could not replace Claude's review credential")?;
        Ok(())
    }
}

#[cfg(not(unix))]
mod store {
    use super::*;

    pub(super) fn validate(_: &str) -> Result<(), String> {
        Err(UNAVAILABLE.into())
    }

    pub(super) fn read(_: &Path) -> Result<Option<Zeroizing<String>>, String> {
        Err(UNAVAILABLE.into())
    }

    pub(super) fn save(_: &Path, _: &str) -> Result<(), String> {
        Err(UNAVAILABLE.into())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::{symlink, PermissionsExt},
    };

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_review_service_uses_the_packaged_build_setting() {
        let configured =
            std::env::var_os("BUZZ_BUILD_CLAUDE_AUTH_MODULE").is_some_and(|path| !path.is_empty());
        assert_eq!(enabled(), configured);
    }

    #[tokio::test]
    async fn exchanges_the_one_line_file_with_older_builds_and_only_grants_it_to_reviews() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join(HOME);
        fs::create_dir(&home).unwrap();
        fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
        let token = home.join("token");
        // The previous writer used a private one-line file at this path.
        fs::write(&token, "sk-ant-example-old\n").unwrap();
        fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();

        let review = Launch {
            bundled: true,
            protected_claude: true,
            agent: false,
            config_home: home.to_str(),
        };
        let mut command = tokio::process::Command::new("claude");
        for refused in [
            Launch {
                bundled: false,
                ..review
            },
            Launch {
                protected_claude: false,
                ..review
            },
            Launch {
                agent: true,
                ..review
            },
            Launch {
                config_home: root.path().to_str(),
                ..review
            },
        ] {
            assert!(grant_at(&mut command, refused, home.clone()).await.is_err());
        }
        assert!(!command.as_std().get_envs().any(|(name, _)| name == ENV));
        grant_at(&mut command, review, home.clone()).await.unwrap();
        assert!(command.as_std().get_envs().any(|(name, value)| {
            name == ENV && value.and_then(std::ffi::OsStr::to_str) == Some("sk-ant-example-old")
        }));

        store::save(&home, "sk-ant-example-new").unwrap();
        assert_eq!(fs::read_to_string(&token).unwrap(), "sk-ant-example-new\n");
        assert_eq!(
            fs::metadata(&token).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn refuses_linked_review_storage() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join(HOME);
        fs::create_dir(&home).unwrap();
        fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
        let other = root.path().join("elsewhere");
        fs::write(&other, "sk-ant-example-other\n").unwrap();
        symlink(&other, home.join("token")).unwrap();
        assert!(store::read(&home).is_err());
        assert!(store::save(&home, "sk-ant-example-new").is_err());
        assert_eq!(fs::read_to_string(other).unwrap(), "sk-ant-example-other\n");
    }
}
