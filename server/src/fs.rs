//! Server-side directory listing for the client's working-directory folder
//! picker. Browses the hosting machine's real filesystem; access is already
//! gated by the bearer token (which grants full PTY/shell access anyway), so no
//! path is off-limits — the whole tree is navigable from `/`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use switchboard_shared::{FsEntry, FsListing, FsSearch, FsStat};

use crate::error::{AppError, AppResult};

/// [`std::fs::canonicalize`], but without the Windows extended-length (`\\?\`)
/// prefix the OS resolver adds. The result is shown in the client (and stored as
/// a workspace's working directory), so it should read the way a user would type
/// it: `C:\Users`, not `\\?\C:\Users`.
pub fn canonicalize(path: &Path) -> std::io::Result<PathBuf> {
    path.canonicalize().map(simplify)
}

/// Drop a verbatim prefix when the shorter spelling still names the same file.
/// A no-op on non-Windows hosts, where paths never carry one.
fn simplify(path: PathBuf) -> PathBuf {
    if cfg!(windows) {
        if let Some(plain) = path.to_str().and_then(strip_verbatim) {
            return PathBuf::from(plain);
        }
    }
    path
}

/// Rewrite an extended-length Windows path into its plain form, or `None` when
/// there is no prefix to drop — or when dropping it would change which file the
/// path names. Deliberately plain string work: `std::path`'s prefix parsing
/// exists only on Windows, and this keeps the rules testable on every host.
fn strip_verbatim(text: &str) -> Option<String> {
    /// Longest path the ordinary Win32 APIs accept, excluding the trailing NUL.
    /// Past it, only the verbatim spelling resolves at all.
    const MAX_PATH: usize = 259;

    // `\\?\UNC\server\share` is a network share — `\\server\share` when plain.
    // `\\?\C:\dir` is a local disk, where the prefix is pure noise.
    let plain = if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{share}")
    } else {
        let rest = text.strip_prefix(r"\\?\")?;
        let mut chars = rest.chars();
        // Anything that isn't `<letter>:` is some other verbatim device.
        if !chars.next().is_some_and(|c| c.is_ascii_alphabetic()) || chars.next() != Some(':') {
            return None;
        }
        rest.to_owned()
    };
    if plain.len() > MAX_PATH {
        return None;
    }
    // The Win32 path layer trims trailing dots and spaces and reroutes reserved
    // device names, so a path containing one only survives verbatim.
    if plain.split('\\').any(|c| !is_literal_component(c)) {
        return None;
    }
    Some(plain)
}

/// Whether a path component means itself to the Win32 path layer.
fn is_literal_component(name: &str) -> bool {
    if name.ends_with('.') || name.ends_with(' ') {
        return false;
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CLOCK$") {
        return false;
    }
    // COM1-COM9 and LPT1-LPT9 are serial/parallel ports, not files.
    match stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
    {
        Some(port) => !matches!(port, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"),
        None => true,
    }
}

/// List the immediate children of `path` (or the server user's home directory,
/// then `/`, when `None`). Directories are returned before files; within each
/// group entries are sorted case-insensitively by name. Unreadable entries are
/// skipped rather than failing the whole listing.
pub fn list_dir(path: Option<&str>) -> AppResult<FsListing> {
    let base = match path {
        Some(p) if !p.trim().is_empty() => PathBuf::from(p),
        _ => default_dir(),
    };

    let canonical = canonicalize(&base)
        .map_err(|e| AppError::BadRequest(format!("cannot open '{}': {e}", base.display())))?;
    if !canonical.is_dir() {
        return Err(AppError::BadRequest(format!(
            "not a directory: {}",
            canonical.display()
        )));
    }

    let read = std::fs::read_dir(&canonical)
        .map_err(|e| AppError::BadRequest(format!("cannot read '{}': {e}", canonical.display())))?;

    let mut entries: Vec<FsEntry> = read
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let is_dir = e.file_type().ok()?.is_dir();
            Some(FsEntry {
                name,
                path: e.path().to_string_lossy().into_owned(),
                is_dir,
            })
        })
        .collect();

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(FsListing {
        path: canonical.to_string_lossy().into_owned(),
        parent: canonical.parent().map(|p| p.to_string_lossy().into_owned()),
        entries,
    })
}

/// Recursively search `path` for entries whose name contains `query`
/// (case-insensitive), returning the ancestor directories that lead to each
/// match. A matching directory stops the descent: the client reveals its whole
/// subtree once the folder itself matches. Bounds stop early with `truncated`
/// so a huge or deep tree cannot hang the server.
pub fn search_dir(
    path: &str,
    query: &str,
    max_dirs: usize,
    max_depth: usize,
    max_ms: u64,
) -> AppResult<FsSearch> {
    if path.trim().is_empty() {
        return Err(AppError::BadRequest("missing path".into()));
    }
    if query.trim().is_empty() {
        return Err(AppError::BadRequest("missing search query".into()));
    }
    let canonical = canonicalize(Path::new(path))
        .map_err(|e| AppError::BadRequest(format!("cannot open '{path}': {e}")))?;
    if !canonical.is_dir() {
        return Err(AppError::BadRequest(format!(
            "not a directory: {}",
            canonical.display()
        )));
    }

    let needle = query.to_lowercase();
    let mut state = SearchState {
        needle: &needle,
        max_dirs,
        max_depth,
        deadline: Instant::now() + Duration::from_millis(max_ms),
        visited: 0,
        truncated: false,
        chain: Vec::new(),
        dirs: HashSet::new(),
    };
    search_walk(&canonical, 0, &mut state);

    let mut dirs: Vec<String> = state.dirs.into_iter().collect();
    dirs.sort();
    Ok(FsSearch {
        path: canonical.to_string_lossy().into_owned(),
        dirs,
        truncated: state.truncated,
    })
}

struct SearchState<'a> {
    needle: &'a str,
    max_dirs: usize,
    max_depth: usize,
    deadline: Instant,
    visited: usize,
    truncated: bool,
    chain: Vec<String>,
    dirs: HashSet<String>,
}

fn search_walk(dir: &Path, depth: usize, state: &mut SearchState<'_>) {
    if state.truncated {
        return;
    }
    if state.visited >= state.max_dirs || Instant::now() >= state.deadline {
        state.truncated = true;
        return;
    }
    state.visited += 1;
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    state.chain.push(dir.to_string_lossy().into_owned());
    let mut subdirs = Vec::new();
    for entry in read.filter_map(Result::ok) {
        if Instant::now() >= state.deadline {
            state.truncated = true;
            break;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let matches = name.to_lowercase().contains(state.needle);
        if matches {
            for p in &state.chain {
                state.dirs.insert(p.clone());
            }
        }
        if file_type.is_dir() && !matches && depth < state.max_depth {
            subdirs.push(entry.path());
        }
    }
    for sub in subdirs {
        if state.truncated {
            break;
        }
        search_walk(&sub, depth + 1, state);
    }
    state.chain.pop();
}

/// Where the picker opens when no path is given: the server user's home, else
/// the filesystem root.
fn default_dir() -> PathBuf {
    home_dir().unwrap_or_else(|| Path::new("/").to_path_buf())
}

/// The server user's home directory, or `None` when the host tells us nothing.
/// Windows sets `USERPROFILE` rather than `HOME`, and a service host may set
/// neither.
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
}

/// Modification time of `meta` as unix millis, `0` when the platform can't
/// report one. Shared by [`stat`] and the editor's file read/write so the
/// client compares a consistent representation.
pub fn mtime_millis(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Report whether `path` exists on the hosting machine and, if so, whether it's
/// a directory. A missing path is not an error — the caller (workspace creation)
/// uses `exists == false` to offer creating the folder. Symlinks are followed.
pub fn stat(path: &str) -> AppResult<FsStat> {
    if path.trim().is_empty() {
        return Err(AppError::BadRequest("missing path".into()));
    }
    match std::fs::metadata(path) {
        Ok(m) => Ok(FsStat {
            exists: true,
            is_dir: m.is_dir(),
            mtime: mtime_millis(&m),
            size: if m.is_dir() { 0 } else { m.len() as i64 },
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(FsStat {
            exists: false,
            is_dir: false,
            mtime: 0,
            size: 0,
        }),
        Err(e) => Err(AppError::BadRequest(format!("cannot stat '{path}': {e}"))),
    }
}

/// Create directory `path` (and any missing parents) on the hosting machine.
/// Idempotent: succeeds if the directory already exists.
pub fn mkdir(path: &str) -> AppResult<()> {
    if path.trim().is_empty() {
        return Err(AppError::BadRequest("missing path".into()));
    }
    std::fs::create_dir_all(path)
        .map_err(|e| AppError::BadRequest(format!("cannot create '{path}': {e}")))?;
    Ok(())
}

/// Reject a proposed file/directory name that isn't a single, safe path segment.
/// Names must be non-empty and free of path separators, NULs, and `.`/`..` so a
/// rename/upload can't escape its parent directory.
fn validate_name(name: &str) -> AppResult<()> {
    let ok = !name.trim().is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0');
    if ok {
        Ok(())
    } else {
        Err(AppError::BadRequest(format!("invalid name: {name}")))
    }
}

/// Rename a file or directory to a sibling `new_name` in the same parent.
pub fn rename(path: &str, new_name: &str) -> AppResult<()> {
    validate_name(new_name)?;
    let canonical = canonicalize(Path::new(path))
        .map_err(|e| AppError::BadRequest(format!("cannot open '{path}': {e}")))?;
    let parent = canonical
        .parent()
        .ok_or_else(|| AppError::BadRequest("cannot rename the filesystem root".into()))?;
    let target = parent.join(new_name);
    if target.exists() {
        return Err(AppError::BadRequest(format!("already exists: {new_name}")));
    }
    std::fs::rename(&canonical, &target)
        .map_err(|e| AppError::BadRequest(format!("cannot rename '{path}': {e}")))?;
    Ok(())
}

/// Create an empty file or a directory named `name` inside existing directory
/// `dir` (file-tree context menu). Rejects an existing target so a create never
/// silently clobbers an entry.
pub fn create(dir: &str, name: &str, is_dir: bool) -> AppResult<()> {
    validate_name(name)?;
    let canonical = canonicalize(Path::new(dir))
        .map_err(|e| AppError::BadRequest(format!("cannot open '{dir}': {e}")))?;
    if !canonical.is_dir() {
        return Err(AppError::BadRequest(format!("not a directory: {dir}")));
    }
    let target = canonical.join(name);
    if target.exists() {
        return Err(AppError::BadRequest(format!("already exists: {name}")));
    }
    let result = if is_dir {
        std::fs::create_dir(&target)
    } else {
        std::fs::write(&target, b"")
    };
    result.map_err(|e| AppError::BadRequest(format!("cannot create '{name}': {e}")))?;
    Ok(())
}

/// Delete a file, or a directory and all its contents.
pub fn delete(path: &str) -> AppResult<()> {
    let canonical = canonicalize(Path::new(path))
        .map_err(|e| AppError::BadRequest(format!("cannot open '{path}': {e}")))?;
    let result = if canonical.is_dir() {
        std::fs::remove_dir_all(&canonical)
    } else {
        std::fs::remove_file(&canonical)
    };
    result.map_err(|e| AppError::BadRequest(format!("cannot delete '{path}': {e}")))?;
    Ok(())
}

/// Write `bytes` to a new file `name` inside existing directory `dir`. Rejects an
/// existing target so an upload never silently clobbers a file.
pub fn upload(dir: &str, name: &str, bytes: &[u8]) -> AppResult<()> {
    validate_name(name)?;
    let canonical = canonicalize(Path::new(dir))
        .map_err(|e| AppError::BadRequest(format!("cannot open '{dir}': {e}")))?;
    if !canonical.is_dir() {
        return Err(AppError::BadRequest(format!("not a directory: {dir}")));
    }
    let target = canonical.join(name);
    if target.exists() {
        return Err(AppError::BadRequest(format!("already exists: {name}")));
    }
    std::fs::write(&target, bytes)
        .map_err(|e| AppError::BadRequest(format!("cannot write '{name}': {e}")))?;
    Ok(())
}

/// Read a file's raw bytes for download, returning its base name alongside them.
/// Rejects directories.
pub fn read_bytes(path: &str) -> AppResult<(String, Vec<u8>)> {
    if path.trim().is_empty() {
        return Err(AppError::BadRequest("missing file path".into()));
    }
    let canonical = canonicalize(Path::new(path))
        .map_err(|e| AppError::BadRequest(format!("cannot open '{path}': {e}")))?;
    if canonical.is_dir() {
        return Err(AppError::BadRequest(format!(
            "not a file: {}",
            canonical.display()
        )));
    }
    let name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "download".into());
    let bytes = std::fs::read(&canonical)
        .map_err(|e| AppError::BadRequest(format!("cannot read '{path}': {e}")))?;
    Ok((name, bytes))
}

/// Build a zip of directory `path` in a temp file, returning the archive's name
/// and the file. The caller streams and then drops the file, which removes it.
///
/// The archive contains the folder itself as its top level, so extracting it
/// recreates the tree the user downloaded. Walks iteratively (a deep tree can't
/// exhaust the stack) and is written to disk rather than memory so a large tree
/// doesn't sit in the server's heap.
pub fn zip_dir(path: &str) -> AppResult<(String, tempfile::TempPath)> {
    if path.trim().is_empty() {
        return Err(AppError::BadRequest("missing folder path".into()));
    }
    let canonical = canonicalize(Path::new(path))
        .map_err(|e| AppError::BadRequest(format!("cannot open '{path}': {e}")))?;
    if !canonical.is_dir() {
        return Err(AppError::BadRequest(format!(
            "not a directory: {}",
            canonical.display()
        )));
    }
    let top = canonical
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "archive".into());

    let mut temp = tempfile::Builder::new()
        .prefix("switchboard-download-")
        .suffix(".zip")
        .tempfile()
        .map_err(|e| AppError::Other(anyhow::anyhow!("cannot create temp archive: {e}")))?;
    // If TMPDIR lives inside the folder being archived, the archive must not
    // include itself. Canonicalize so a symlinked temp dir still compares equal
    // to the spelling `read_dir` hands back.
    let temp_path = canonicalize(temp.path()).unwrap_or_else(|_| temp.path().to_path_buf());

    {
        let mut zip = zip::ZipWriter::new(temp.as_file_mut());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .large_file(true);
        zip.add_directory(top.clone(), options)
            .map_err(|e| AppError::Other(anyhow::anyhow!("cannot write archive: {e}")))?;

        let mut stack = vec![(canonical.clone(), top.clone())];
        while let Some((dir, prefix)) = stack.pop() {
            let read = std::fs::read_dir(&dir).map_err(|e| {
                AppError::BadRequest(format!("cannot read '{}': {e}", dir.display()))
            })?;
            for entry in read {
                let entry = match entry {
                    Ok(e) => e,
                    Err(_) => continue,
                };
                let child = entry.path();
                if child == temp_path {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                let zip_name = format!("{prefix}/{name}");
                let Ok(file_type) = entry.file_type() else {
                    continue;
                };
                if file_type.is_dir() {
                    zip.add_directory(zip_name.clone(), options).map_err(|e| {
                        AppError::Other(anyhow::anyhow!("cannot write archive: {e}"))
                    })?;
                    stack.push((child, zip_name));
                } else if file_type.is_file() {
                    add_zip_file(&mut zip, &child, &zip_name, options)?;
                } else if file_type.is_symlink() {
                    // Follow a link to a file; a link to a directory could loop.
                    if std::fs::metadata(&child).is_ok_and(|m| m.is_file()) {
                        add_zip_file(&mut zip, &child, &zip_name, options)?;
                    }
                }
            }
        }
        zip.finish()
            .map_err(|e| AppError::Other(anyhow::anyhow!("cannot write archive: {e}")))?;
    }

    Ok((format!("{top}.zip"), temp.into_temp_path()))
}

/// Append one file to `zip` under `zip_name`. Entry names are built with `/`
/// separators by the caller, so the archive is portable across hosts.
fn add_zip_file<W: std::io::Write + std::io::Seek>(
    zip: &mut zip::ZipWriter<W>,
    path: &Path,
    zip_name: &str,
    options: zip::write::SimpleFileOptions,
) -> AppResult<()> {
    zip.start_file(zip_name, options)
        .map_err(|e| AppError::Other(anyhow::anyhow!("cannot write archive: {e}")))?;
    let mut src = std::fs::File::open(path)
        .map_err(|e| AppError::BadRequest(format!("cannot read '{}': {e}", path.display())))?;
    std::io::copy(&mut src, zip)
        .map_err(|e| AppError::BadRequest(format!("cannot read '{}': {e}", path.display())))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn strips_windows_verbatim_prefix() {
        // The picker used to show `\\?\C:\Users` for what users call `C:\Users`.
        assert_eq!(strip_verbatim(r"\\?\C:\Users").unwrap(), r"C:\Users");
        assert_eq!(strip_verbatim(r"\\?\C:\").unwrap(), r"C:\");
        assert_eq!(strip_verbatim(r"\\?\d:\srv\repo").unwrap(), r"d:\srv\repo");
        // Network shares keep their UNC spelling.
        assert_eq!(
            strip_verbatim(r"\\?\UNC\build01\share\repo").unwrap(),
            r"\\build01\share\repo"
        );
        // Nothing to strip.
        assert!(strip_verbatim(r"C:\Users").is_none());
        assert!(strip_verbatim("/home/dev").is_none());
        // Other verbatim devices are left alone rather than mangled.
        assert!(strip_verbatim(r"\\?\Volume{7f2a}\data").is_none());
    }

    #[test]
    fn keeps_verbatim_prefix_when_it_is_load_bearing() {
        // Only the verbatim form resolves past MAX_PATH.
        let deep = format!(r"\\?\C:\{}", vec!["segment"; 40].join(r"\"));
        assert!(strip_verbatim(&deep).is_none());
        // Win32 would trim the trailing dot/space, or reroute a device name.
        assert!(strip_verbatim(r"\\?\C:\odd.\file").is_none());
        assert!(strip_verbatim(r"\\?\C:\odd \file").is_none());
        assert!(strip_verbatim(r"\\?\C:\logs\nul.txt").is_none());
        assert!(strip_verbatim(r"\\?\C:\logs\COM1").is_none());
        // ...but names that merely start like one are ordinary files.
        assert!(strip_verbatim(r"\\?\C:\logs\console.txt").is_some());
        assert!(strip_verbatim(r"\\?\C:\logs\COM10").is_some());
    }

    #[test]
    fn lists_dirs_first_then_files_sorted() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("zeta")).unwrap();
        fs::create_dir(dir.path().join("alpha")).unwrap();
        fs::write(dir.path().join("readme.txt"), b"x").unwrap();

        let listing = list_dir(Some(dir.path().to_str().unwrap())).unwrap();

        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["alpha", "zeta", "readme.txt"]);

        let alpha = &listing.entries[0];
        assert!(alpha.is_dir);
        assert!(alpha.path.ends_with("alpha"));

        let readme = listing
            .entries
            .iter()
            .find(|e| e.name == "readme.txt")
            .unwrap();
        assert!(!readme.is_dir);

        // A non-root temp dir always has a parent.
        assert!(listing.parent.is_some());
    }

    #[test]
    fn search_returns_ancestor_dirs_for_nested_matches() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("proj");
        let deep = root.join("src/alpha/beta");
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("Needle.txt"), b"x").unwrap();
        fs::create_dir_all(root.join("other")).unwrap();

        let result = search_dir(root.to_str().unwrap(), "needle", 100, 32, 5000).unwrap();
        assert!(!result.truncated);
        assert_eq!(result.path, canonicalize(&root).unwrap().to_string_lossy());
        let canonical = canonicalize(&root).unwrap();
        let expected = [
            canonical.clone(),
            canonical.join("src"),
            canonical.join("src/alpha"),
            canonical.join("src/alpha/beta"),
        ]
        .map(|p| p.to_string_lossy().into_owned());
        assert_eq!(result.dirs, expected);
    }

    #[test]
    fn search_stops_descent_at_matching_folder_and_flags_bounds() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("proj");
        let target = root.join("target");
        fs::create_dir_all(target.join("inner")).unwrap();
        fs::write(target.join("inner/needle.txt"), b"x").unwrap();

        // The matching folder itself is enough; its subtree is not walked.
        let result = search_dir(root.to_str().unwrap(), "target", 100, 32, 5000).unwrap();
        let canonical = canonicalize(&root).unwrap();
        assert_eq!(result.dirs, vec![canonical.to_string_lossy().into_owned()]);

        // A tiny directory budget cuts the walk short and says so.
        fs::create_dir_all(root.join("a/b/c")).unwrap();
        let cut = search_dir(root.to_str().unwrap(), "nothing", 1, 32, 5000).unwrap();
        assert!(cut.truncated);
        assert!(cut.dirs.is_empty());

        assert!(search_dir(root.to_str().unwrap(), "   ", 100, 32, 5000).is_err());
    }

    #[test]
    fn missing_path_errors() {
        let err = list_dir(Some("/no/such/path/zzz-does-not-exist")).unwrap_err();
        assert!(matches!(err, AppError::BadRequest(_)));
    }

    #[test]
    fn file_path_is_rejected() {
        let f = tempfile::NamedTempFile::new().unwrap();
        let err = list_dir(Some(f.path().to_str().unwrap())).unwrap_err();
        assert!(matches!(err, AppError::BadRequest(_)));
    }

    #[test]
    fn rename_moves_within_parent() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("old.txt");
        fs::write(&f, b"x").unwrap();

        rename(f.to_str().unwrap(), "new.txt").unwrap();
        assert!(!f.exists());
        assert!(dir.path().join("new.txt").exists());
    }

    #[test]
    fn rename_rejects_bad_names_and_existing_target() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        fs::write(&f, b"x").unwrap();
        fs::write(dir.path().join("b.txt"), b"y").unwrap();
        let p = f.to_str().unwrap();

        // Path separators / traversal are rejected before touching disk.
        assert!(rename(p, "../escape").is_err());
        assert!(rename(p, "sub/child").is_err());
        assert!(rename(p, "").is_err());
        // Colliding with an existing sibling is rejected.
        assert!(rename(p, "b.txt").is_err());
        // The original file is untouched by the failed renames.
        assert!(f.exists());
    }

    #[test]
    fn delete_removes_files_and_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        fs::write(&f, b"x").unwrap();
        delete(f.to_str().unwrap()).unwrap();
        assert!(!f.exists());

        let sub = dir.path().join("sub");
        fs::create_dir(&sub).unwrap();
        fs::write(sub.join("nested.txt"), b"y").unwrap();
        delete(sub.to_str().unwrap()).unwrap();
        assert!(!sub.exists());
    }

    #[test]
    fn upload_writes_and_rejects_clobber() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().to_str().unwrap();

        upload(d, "up.txt", b"hello").unwrap();
        assert_eq!(fs::read(dir.path().join("up.txt")).unwrap(), b"hello");

        // A second upload with the same name is rejected (no clobber).
        assert!(upload(d, "up.txt", b"world").is_err());
        // Bad names are rejected.
        assert!(upload(d, "../evil", b"z").is_err());
    }

    #[test]
    fn create_makes_empty_file_and_folder_and_rejects_clobber() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().to_str().unwrap();

        create(d, "new.txt", false).unwrap();
        assert_eq!(fs::read(dir.path().join("new.txt")).unwrap(), b"");

        create(d, "newdir", true).unwrap();
        assert!(dir.path().join("newdir").is_dir());

        // Existing targets are rejected (no clobber), for both kinds.
        assert!(create(d, "new.txt", false).is_err());
        assert!(create(d, "newdir", true).is_err());
        // Bad names are rejected before touching disk.
        assert!(create(d, "../evil", false).is_err());
        assert!(create(d, "a/b", true).is_err());
        assert!(create(d, "", false).is_err());
    }

    #[test]
    fn stat_reports_dir_file_and_missing() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("sub");
        fs::create_dir(&sub).unwrap();
        let file = dir.path().join("f.txt");
        fs::write(&file, b"hello").unwrap();

        let d = stat(sub.to_str().unwrap()).unwrap();
        assert!(d.exists && d.is_dir);
        assert_eq!(d.size, 0);

        let f = stat(file.to_str().unwrap()).unwrap();
        assert!(f.exists && !f.is_dir);
        assert_eq!(f.size, 5);

        let missing = stat(dir.path().join("nope").to_str().unwrap()).unwrap();
        assert!(!missing.exists && !missing.is_dir);
        assert_eq!(missing.size, 0);

        assert!(stat("   ").is_err());
    }

    #[test]
    fn mkdir_creates_nested_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("a/b/c");
        let p = nested.to_str().unwrap();

        mkdir(p).unwrap();
        assert!(nested.is_dir());
        // Re-creating an existing directory succeeds.
        mkdir(p).unwrap();
        assert!(nested.is_dir());

        assert!(mkdir("").is_err());
    }

    #[test]
    fn read_bytes_returns_name_and_contents() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("data.bin");
        fs::write(&f, [0u8, 1, 2, 3]).unwrap();

        let (name, bytes) = read_bytes(f.to_str().unwrap()).unwrap();
        assert_eq!(name, "data.bin");
        assert_eq!(bytes, vec![0u8, 1, 2, 3]);

        // Directories are rejected.
        assert!(read_bytes(dir.path().to_str().unwrap()).is_err());
    }

    #[test]
    fn zip_dir_round_trips_nested_tree() {
        use std::io::Read;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        fs::create_dir_all(root.join("sub/deeper")).unwrap();
        fs::create_dir(root.join("empty")).unwrap();
        fs::write(root.join("readme.txt"), b"hello").unwrap();
        fs::write(root.join("sub/deeper/data.bin"), [0u8, 1, 2]).unwrap();

        let (name, temp) = zip_dir(root.to_str().unwrap()).unwrap();
        assert_eq!(name, "project.zip");

        let mut archive = zip::ZipArchive::new(std::fs::File::open(&temp).unwrap()).unwrap();
        let mut names = Vec::new();
        for i in 0..archive.len() {
            names.push(archive.by_index(i).unwrap().name().to_string());
        }
        // The folder is the archive's top level, empty folders survive, and
        // nested entries use forward slashes.
        assert!(names.contains(&"project/".to_string()));
        assert!(names.contains(&"project/readme.txt".to_string()));
        assert!(names.contains(&"project/sub/".to_string()));
        assert!(names.contains(&"project/sub/deeper/data.bin".to_string()));
        assert!(names.contains(&"project/empty/".to_string()));

        let mut readme = String::new();
        archive
            .by_name("project/readme.txt")
            .unwrap()
            .read_to_string(&mut readme)
            .unwrap();
        assert_eq!(readme, "hello");
        let mut data = Vec::new();
        archive
            .by_name("project/sub/deeper/data.bin")
            .unwrap()
            .read_to_end(&mut data)
            .unwrap();
        assert_eq!(data, vec![0u8, 1, 2]);

        // Files and empty paths are rejected before anything is written.
        assert!(zip_dir(root.join("readme.txt").to_str().unwrap()).is_err());
        assert!(zip_dir("").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn zip_dir_skips_symlinked_directories() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        let outside = dir.path().join("outside");
        fs::create_dir_all(root.join("real")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(root.join("real/f.txt"), b"x").unwrap();
        fs::write(outside.join("secret.txt"), b"y").unwrap();
        symlink(&outside, root.join("link")).unwrap();

        let (_, temp) = zip_dir(root.to_str().unwrap()).unwrap();
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&temp).unwrap()).unwrap();
        let mut names = Vec::new();
        for i in 0..archive.len() {
            names.push(archive.by_index(i).unwrap().name().to_string());
        }
        // Following the link would both escape the folder and risk a cycle.
        assert!(names.iter().all(|n| !n.contains("link")));
        assert!(names.contains(&"root/real/f.txt".to_string()));
    }
}
