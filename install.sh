#!/bin/sh
# install.sh — Download and install the latest devo binary for Linux / macOS.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/7df-lab/devo/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/7df-lab/devo/main/install.sh | sh -s -- --version v0.2.0

set -eu

APP="devo"
REPO="7df-lab/devo"
INSTALL_DIR_DEFAULT="${HOME}/.devo/bin"

MUTED="$(printf '\033[0;2m')"
RED="$(printf '\033[0;31m')"
ORANGE="$(printf '\033[38;5;214m')"
NC="$(printf '\033[0m')"

requested_version="${VERSION:-}"
binary_path=""
no_modify_path="false"
[ "${DEVO_NO_MODIFY_PATH:-}" != "1" ] || no_modify_path="true"
offline_mode="false"
install_dir="${DEVO_INSTALL_DIR:-$INSTALL_DIR_DEFAULT}"
skip_app_install="false"
package_bundle_dir=""
assume_yes="${DEVO_INSTALL_ASSUME_YES:-false}"

usage() {
    cat <<EOF
devo Installer

Usage: install.sh [options]

Options:
    -h, --help              Display this help message
    -v, --version <version> Install a specific version (for example: v0.2.0)
    -b, --binary <path>     Install from a local binary instead of downloading
        --install-dir <dir> Install into a custom directory
        --offline           Install from assets placed next to install.sh without network access
        --offline-packages <dir> Apply an offline package kit to an existing install
        --yes               Confirm the selected existing installation
        --no-modify-path    Don't modify shell config files

Environment:
    VERSION                 Same as --version
    DEVO_INSTALL_DIR        Same as --install-dir
    DEVO_RUNTIME_CACHE      Shared private runtime cache (default: XDG cache/devo/runtimes)
    DEVO_RELEASE_BASE_URL   Release mirror/CDN base, followed by /<version>/<asset>
    DEVO_RUNTIME_BASE_URL   Optional runtime CDN base, followed by /<runtime-asset>
    DEVO_NO_MODIFY_PATH=1   Same as --no-modify-path
    DEVO_NODE              Path to an existing Node.js executable
    DEVO_PYTHON            Path to an existing CPython executable

Examples:
    curl -fsSL https://raw.githubusercontent.com/7df-lab/devo/main/install.sh | sh
    curl -fsSL https://raw.githubusercontent.com/7df-lab/devo/main/install.sh | sh -s -- --version v0.2.0
    sh ./install.sh --offline
    ./install.sh --binary ./target/release/devo
EOF
}

print_message() {
    level="$1"
    message="$2"

    case "$level" in
        info) color="$NC" ;;
        warning) color="$ORANGE" ;;
        error) color="$RED" ;;
        *) color="$NC" ;;
    esac

    printf '%b%s%b\n' "$color" "$message" "$NC"
}

die() {
    print_message error "$1" >&2
    exit 1
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        -h|--help)
            usage
            exit 0
            ;;
        -v|--version)
            if [ -n "${2:-}" ]; then
                requested_version="$2"
                shift 2
            else
                die "Error: --version requires a version argument"
            fi
            ;;
        -b|--binary)
            if [ -n "${2:-}" ]; then
                binary_path="$2"
                shift 2
            else
                die "Error: --binary requires a path argument"
            fi
            ;;
        --install-dir)
            if [ -n "${2:-}" ]; then
                install_dir="$2"
                shift 2
            else
                die "Error: --install-dir requires a directory argument"
            fi
            ;;
        --offline)
            offline_mode="true"
            shift
            ;;
        --offline-packages)
            if [ -n "${2:-}" ]; then
                package_bundle_dir="$2"
                shift 2
            else
                die "Error: --offline-packages requires a package kit directory"
            fi
            ;;
        --yes)
            assume_yes="true"
            shift
            ;;
        --no-modify-path)
            no_modify_path="true"
            shift
            ;;
        *)
            print_message warning "Warning: Unknown option '$1'" >&2
            shift
            ;;
    esac
done

require_command() {
    command_name="$1"
    hint="$2"

    if ! command -v "$command_name" >/dev/null 2>&1; then
        die "$hint"
    fi
}

is_truthy() {
    case "${1:-}" in
        1|true|TRUE|yes|YES|on|ON) return 0 ;;
        *) return 1 ;;
    esac
}



normalize_version() {
    version="$1"
    version="${version#v}"
    printf 'v%s\n' "$version"
}

detect_target() {
    raw_os="$(uname -s)"
    raw_arch="$(uname -m)"

    case "$raw_os" in
        Linux) os="unknown-linux-musl" ;;
        Darwin) os="apple-darwin" ;;
        *)
            die "Unsupported OS: $raw_os. This installer supports Linux and macOS. For Windows, use install.ps1."
            ;;
    esac

    case "$raw_arch" in
        x86_64|amd64) arch="x86_64" ;;
        aarch64|arm64) arch="aarch64" ;;
        *)
            die "Unsupported architecture: $raw_arch"
            ;;
    esac

    printf '%s-%s\n' "$arch" "$os"
}

resolve_latest_version() {
    require_command curl "Error: 'curl' is required but not installed."
    require_command sed "Error: 'sed' is required but not installed."

    latest="$(
        curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
            | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' \
            | sed -n '1p'
    )"

    if [ -z "$latest" ]; then
        die "Failed to resolve the latest release version"
    fi

    printf '%s\n' "$latest"
}

path_contains() {
    case ":${PATH:-}:" in
        *:"$1":*) return 0 ;;
        *) return 1 ;;
    esac
}

can_install_to_dir() {
    dir="$1"

    if [ -d "$dir" ]; then
        [ -w "$dir" ]
        return
    fi

    parent="$(dirname "$dir")"
    while [ ! -d "$parent" ]; do
        next_parent="$(dirname "$parent")"
        if [ "$next_parent" = "$parent" ]; then
            return 1
        fi
        parent="$next_parent"
    done

    [ -w "$parent" ]
}

choose_shell_profile() {
    shell_name="${SHELL:-}"
    shell_name="${shell_name##*/}"
    xdg_config_home="${XDG_CONFIG_HOME:-$HOME/.config}"

    case "$shell_name" in
        zsh)
            for candidate in "${ZDOTDIR:-$HOME}/.zshrc" "${ZDOTDIR:-$HOME}/.zshenv" "$xdg_config_home/zsh/.zshrc" "$xdg_config_home/zsh/.zshenv"; do
                if [ -f "$candidate" ]; then
                    printf '%s\n' "$candidate"
                    return
                fi
            done
            printf '%s\n' "${ZDOTDIR:-$HOME}/.zshrc"
            ;;
        bash)
            for candidate in "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile" "$xdg_config_home/bash/.bashrc" "$xdg_config_home/bash/.bash_profile"; do
                if [ -f "$candidate" ]; then
                    printf '%s\n' "$candidate"
                    return
                fi
            done
            printf '%s\n' "$HOME/.bashrc"
            ;;
        sh|dash|ksh|ash)
            if [ -f "$HOME/.profile" ]; then
                printf '%s\n' "$HOME/.profile"
            else
                printf '%s\n' "$HOME/.profile"
            fi
            ;;
        fish)
            if [ -f "$HOME/.config/fish/config.fish" ]; then
                printf '%s\n' "$HOME/.config/fish/config.fish"
            else
                printf '%s\n' "$HOME/.config/fish/config.fish"
            fi
            ;;
        *)
            printf '\n'
            ;;
    esac
}

ensure_path_in_profile() {
    target_install_dir="$1"
    profile="$2"
    if [ -z "$profile" ]; then
        return 1
    fi

    if [ -e "$profile" ] && [ ! -w "$profile" ]; then
        return 1
    fi

    mkdir -p "$(dirname "$profile")"

    path_line="$(shell_path_line "$target_install_dir")"
    if [ -f "$profile" ] && grep -Fx -e "$path_line" "$profile" >/dev/null 2>&1; then
        return 0
    fi

    {
        printf '\n# added by devo installer\n'
        printf '%s\n' "$path_line"
    } >> "$profile"
    printf '%s\n%s\n' "$profile" "$path_line" >> "$target_install_dir/.devo-path"
}

shell_path_line() {
    case "${SHELL:-}" in
        */fish|fish)
            escaped="$(printf '%s' "$1" | sed "s/[\\\\']/\\\\&/g")"
            printf "fish_add_path --path '%s'\n" "$escaped"
            ;;
        *)
            escaped="$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
            printf "export PATH='%s':\"\$PATH\"\n" "$escaped"
            ;;
    esac
}

print_path_hint() {
    target_install_dir="$1"

    if path_contains "$target_install_dir"; then
        return
    fi

    if [ "$no_modify_path" = "true" ]; then
        print_message warning "Add ${target_install_dir} to your PATH to run devo from any terminal:"
        print_message info "  $(shell_path_line "$target_install_dir")"
        return
    fi

    profile="$(choose_shell_profile)"
    if ensure_path_in_profile "$target_install_dir" "$profile"; then
        print_message info "${MUTED}Updated PATH in ${NC}${profile}"
        print_message info "${MUTED}Open a new terminal or run:${NC}"
        print_message info "  . \"$profile\""
        return
    fi

    print_message warning "Couldn't update your shell profile automatically. Add this line manually:"
    print_message info "  $(shell_path_line "$target_install_dir")"
}

existing_devo_path() {
    if [ -x "${install_dir}/${APP}" ]; then
        printf '%s\n' "${install_dir}/${APP}"
        return 0
    fi

    command -v "$APP" 2>/dev/null || return 1
}

normalize_devo_version_output() {
    raw_version="$1"

    for part in $raw_version; do
        case "$part" in
            v[0-9]*.[0-9]*.[0-9]*)
                printf '%s\n' "$part"
                return
                ;;
            [0-9]*.[0-9]*.[0-9]*)
                printf 'v%s\n' "$part"
                return
                ;;
        esac
    done

    if [ -n "$raw_version" ]; then
        printf '%s\n' "$raw_version"
    else
        printf 'unknown\n'
    fi
}

installed_devo_version() {
    installed_path="$1"
    raw_version="$("$installed_path" --version 2>/dev/null || printf '')"
    normalize_devo_version_output "$raw_version"
}

print_version_transition() {
    target_version="$1"
    installed_path="$(existing_devo_path || true)"

    if [ -n "$installed_path" ]; then
        current_version="$(installed_devo_version "$installed_path")"
    else
        current_version="not installed"
    fi

    print_message info "${MUTED}Version: ${NC}${current_version}${MUTED} -> ${NC}${target_version}"
}

check_version() {
    expected_version="$1"
    if [ -x "$install_dir/devo" ] && bundle_complete "$install_dir" && use_bundled_runtimes "$install_dir"; then
        if [ "$(installed_devo_version "$install_dir/devo")" = "$expected_version" ]; then
            print_message info "Devo $expected_version and its runtimes are already installed."
            skip_app_install="true"
        fi
    fi
}

find_extracted_binary() {
    search_dir="$1"
    binary_name="${2:-$APP}"
    found_binary="$(find "$search_dir" -name "$binary_name" -type f | sed -n '1p')"

    if [ -z "$found_binary" ]; then
        die "Failed to locate the ${binary_name} binary inside the downloaded archive"
    fi

    printf '%s\n' "$found_binary"
}

resolve_external_runtime() (
    [ -n "$2" ] || exit 0
    case "$2" in *'
'*) die "$1 must be a single-line executable path." ;; esac
    parent="$(cd "$(dirname -- "$2")" && pwd -P)" || die "Cannot resolve $1: $2"
    absolute="$parent/$(basename -- "$2")"
    [ -f "$absolute" ] && [ -x "$absolute" ] || die "$1 must point to an executable file: $2"
    # Keep the invocation path for virtualenvs, but check the actual target
    # so a link into a previous bundle cannot break when that bundle is swapped.
    resolved="$absolute"
    count=0
    while :; do
        for owned in runtime tui devo rg devo-web-mcp; do
            case "$resolved" in "$install_dir/$owned"|"$install_dir/$owned/"*)
                die "$1 must point to an executable outside Devo-managed installation files."
            esac
        done
        [ -L "$resolved" ] || break
        count=$((count + 1))
        [ "$count" -le 40 ] || die "Too many symbolic links in $1."
        destination="$(readlink "$resolved")"
        case "$destination" in /*) ;; *) destination="$(dirname -- "$resolved")/$destination" ;; esac
        resolved="$(cd "$(dirname -- "$destination")" && pwd -P)/$(basename -- "$destination")"
    done
    printf '%s\n' "$absolute"
)

use_bundled_runtimes() {
    # Explicit runtime choices are re-probed even if the version and path match.
    [ -z "$external_node$external_python" ] &&
        [ ! -e "$1/runtime/node.external" ] && [ ! -e "$1/runtime/python.external" ]
}

prepare_external_runtimes() (
    [ -n "$external_node$external_python" ] || exit 0
    runtime="$1/runtime"
    grep -Eq '"externalRuntimePaths"[[:space:]]*:[[:space:]]*true' "$runtime/manifest.json" ||
        die "This Devo release does not support custom runtimes. Use a newer release or clear DEVO_NODE and DEVO_PYTHON."
    if [ -n "$external_node" ]; then
        case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; *) arch=x64 ;; esac
        if ! result="$(unset NODE_OPTIONS NODE_PATH; "$external_node" -e '
const [major, minor] = process.versions.node.split(".").map(Number);
if ((major > 22 || major === 22 && minor >= 8) && process.arch === process.argv[1]) {
    console.log("devo-node-compatible");
} else {
    process.exitCode = 1;
}
' "$arch")" || [ "$result" != "devo-node-compatible" ]; then
            die "DEVO_NODE requires a working Node.js 22.8+ executable for $arch: $external_node"
        fi
        rm -f "$runtime/node/bin/node" "$runtime/node.path"
        printf '%s\n' "$external_node" > "$runtime/node.external"
    fi
    if [ -n "$external_python" ]; then
        if ! result="$("$external_python" -I -S -B -c '
import sys, sysconfig
if sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 13) or sysconfig.get_config_var("Py_GIL_DISABLED"):
    sys.exit("Devo requires standard CPython 3.13")
sys.path.insert(0, sys.argv[1])
import ssl, sqlite3, ctypes, rlm.repl, mcp, tyro, dill, lxml.etree, pydantic_core
print("devo-python-compatible")
' "$runtime/python-site")" || [ "$result" != "devo-python-compatible" ]; then
            die "DEVO_PYTHON requires standard CPython 3.13 and must load the bundled Python dependencies: $external_python"
        fi
        rm -rf "$runtime/python" "$runtime/python.path"
        printf '%s\n' "$external_python" > "$runtime/python.external"
    fi
)

bundle_complete() (
    for component in runtime/manifest.json runtime/python-site/dill/__init__.py runtime/python-site/rlm/repl.py tui/src/index.js rg devo; do
        [ -f "$1/$component" ] || return 1
    done
    for kind in node python; do
        if [ -f "$1/runtime/$kind.external" ]; then
            executable="$(cat "$1/runtime/$kind.external")"
            case "$executable" in /*) ;; *) return 1 ;; esac
            [ -f "$executable" ] && [ -x "$executable" ] || return 1
            continue
        fi
        runtime_root="$1/runtime/$kind"
        if [ -f "$1/runtime/$kind.path" ]; then
            runtime_root="$(cat "$1/runtime/$kind.path")"
            case "$runtime_root" in /*) ;; *) return 1 ;; esac
        fi
        case "$kind" in node) binary="bin/node" ;; python) binary="bin/python3" ;; esac
        [ -x "$runtime_root/$binary" ] || return 1
        if [ -f "$1/runtime/$kind.path" ]; then
            cache_entry="$(dirname "$(dirname "$runtime_root")")"
            [ -f "$cache_entry/.complete" ] && [ -f "$cache_entry/.binary.sha256" ] || return 1
            [ "$(cat "$cache_entry/.complete")" = "$(basename "$cache_entry")" ] || return 1
            [ "$(sha256_file "$runtime_root/$binary")" = "$(cat "$cache_entry/.binary.sha256")" ] || return 1
        fi
    done
)

validate_package_runtime() (
    root="$1"
    receipt="$root/runtime/packages-runtime.json"
    [ -f "$receipt" ] || exit 0
    node_executable="$root/runtime/node/bin/node"
    [ -f "$root/runtime/node.external" ] && node_executable="$(cat "$root/runtime/node.external")"
    [ -f "$root/runtime/node.path" ] && node_executable="$(cat "$root/runtime/node.path")/bin/node"
    if ! (unset NODE_OPTIONS NODE_PATH; "$node_executable" -e '
const fs = require("node:fs");
const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (value.schema !== 1 || !(value.node === null || typeof value.node === "string")
    || !(value.nodeAbi === null || /^\d+$/.test(value.nodeAbi))
    || !(value.python === null || typeof value.python === "string")) process.exit(1);
' "$receipt" >/dev/null 2>&1); then
        die "Offline package runtime metadata is invalid."
    fi
    expected_node_abi="$(sed -n 's/^[[:space:]]*"nodeAbi":[[:space:]]*"\([^"]*\)".*/\1/p' "$receipt")"
    if [ -n "$expected_node_abi" ] && [ "$expected_node_abi" != "null" ]; then
        actual_node_abi="$(unset NODE_OPTIONS NODE_PATH; "$node_executable" -p 'process.versions.modules' 2>/dev/null || true)"
        [ "$actual_node_abi" = "$expected_node_abi" ] || die "The selected Node.js runtime has ABI $actual_node_abi, but this offline bundle's Node packages require ABI $expected_node_abi. Use the matching DEVO_NODE or prepare packages for the bundled runtime."
    fi
    expected_python="$(sed -n 's/^[[:space:]]*"python":[[:space:]]*"\([^"]*\)".*/\1/p' "$receipt")"
    if [ -n "$expected_python" ] && [ "$expected_python" != "null" ]; then
        python_executable="$root/runtime/python/bin/python3"
        [ -f "$root/runtime/python.external" ] && python_executable="$(cat "$root/runtime/python.external")"
        [ -f "$root/runtime/python.path" ] && python_executable="$(cat "$root/runtime/python.path")/bin/python3"
        actual_python_minor="$("$python_executable" -c 'import sys; print("%s.%s" % sys.version_info[:2])' 2>/dev/null || true)"
        expected_python_minor="$(printf '%s' "$expected_python" | awk -F. '{print $1 "." $2}')"
        [ "$actual_python_minor" = "$expected_python_minor" ] || die "The selected Python runtime is $actual_python_minor, but this offline bundle's Python packages require $expected_python_minor. Use the matching DEVO_PYTHON or prepare packages for the bundled runtime."
    fi
)

preserve_user_packages() (
    old_root="$1"
    new_root="$2"
    old_runtime="$old_root/runtime"
    new_runtime="$new_root/runtime"
    [ -d "$old_runtime" ] || exit 0

    old_site="$old_runtime/python-site"
    new_site="$new_runtime/python-site"
    if [ -d "$old_site" ] && [ -d "$new_site" ]; then
        base_site="$new_runtime/.python-site-base.$$"
        mv "$new_site" "$base_site"
        mkdir "$new_site"
        cp -R "$old_site/." "$new_site/"
        cp -R "$base_site/." "$new_site/"
        rm -rf "$base_site"
    fi

    old_node="$old_runtime/node"
    new_node="$new_runtime/node"
    mkdir -p "$new_node"
    if [ -d "$old_node/lib/node_modules" ]; then
        mkdir -p "$new_node/lib"
        new_modules="$new_node/lib/node_modules"
        base_modules="$new_node/lib/.node_modules-base.$$"
        if [ -d "$new_modules" ]; then mv "$new_modules" "$base_modules"; fi
        mkdir -p "$new_modules"
        cp -R "$old_node/lib/node_modules/." "$new_modules/"
        if [ -d "$base_modules" ]; then
            cp -R "$base_modules/." "$new_modules/"
            rm -rf "$base_modules"
        fi
    fi
    if [ -d "$old_node/bin" ]; then
        mkdir -p "$new_node/bin"
        for item in "$old_node/bin/"*; do
            [ -e "$item" ] || [ -L "$item" ] || continue
            [ "$(basename "$item")" = "node" ] && continue
            target="$new_node/bin/$(basename "$item")"
            if [ ! -e "$target" ] && [ ! -L "$target" ]; then cp -R "$item" "$target"; fi
        done
    fi
    if [ ! -f "$new_runtime/packages.json" ]; then
        printf '{"schema":1,"python":[],"node":[]}\n' > "$new_runtime/packages.json"
    fi
    if [ -f "$old_runtime/packages.json" ] && [ -f "$new_runtime/packages.json" ] &&
        awk '
            /"(python|node)"[[:space:]]*:/ {
                if ($0 ~ /\[[[:space:]]*"/) found = 1
                active = ($0 !~ /\][[:space:]]*,?[[:space:]]*$/)
                next
            }
            active && /"/ { found = 1 }
            active && /\]/ { active = 0 }
            END { exit !found }
        ' "$old_runtime/packages.json"; then
        package_node="$new_runtime/node/bin/node"
        [ -f "$new_runtime/node.external" ] && package_node="$(cat "$new_runtime/node.external")"
        [ -f "$new_runtime/node.path" ] && package_node="$(cat "$new_runtime/node.path")/bin/node"
        unset NODE_OPTIONS NODE_PATH
        "$package_node" - "$old_runtime/packages.json" "$new_runtime/packages.json" <<'NODE'
const fs = require("node:fs");
const [oldPath, newPath] = process.argv.slice(2);
const old = JSON.parse(fs.readFileSync(oldPath, "utf8"));
const current = JSON.parse(fs.readFileSync(newPath, "utf8"));
const incoming = JSON.parse(fs.readFileSync(newPath, "utf8"));
const key = (value, kind) => kind === "node"
  ? (value.startsWith("@") ? value.slice(0, value.lastIndexOf("@")) : value.slice(0, value.lastIndexOf("@")))
  : value.split("==", 1)[0].split("[", 1)[0].toLowerCase().replace(/[-_.]+/g, "-");
for (const kind of ["python", "node"]) {
  const merged = new Map(old[kind].map(value => [key(value, kind), value]));
  for (const value of current[kind]) merged.set(key(value, kind), value);
  current[kind] = [...merged.values()];
}
const oldRuntimePath = oldPath.replace(/packages\.json$/, "packages-runtime.json");
const newRuntimePath = newPath.replace(/packages\.json$/, "packages-runtime.json");
if (fs.existsSync(oldRuntimePath) && fs.existsSync(newRuntimePath)) {
  const oldRuntime = JSON.parse(fs.readFileSync(oldRuntimePath, "utf8"));
  const newRuntime = JSON.parse(fs.readFileSync(newRuntimePath, "utf8"));
  for (const kind of ["python", "node"]) {
    if (old[kind].length && !incoming[kind].length) {
      newRuntime[kind] = oldRuntime[kind];
      if (kind === "node") newRuntime.nodeAbi = oldRuntime.nodeAbi;
    }
  }
  fs.writeFileSync(newRuntimePath, JSON.stringify(newRuntime, null, 2) + "\n");
}
fs.writeFileSync(newPath, JSON.stringify(current, null, 2) + "\n");
NODE
    fi
)

ensure_node_command() (
    runtime="$1/runtime"
    [ -f "$runtime/node.external" ] || exit 0
    executable="$(cat "$runtime/node.external")"
    prefix_bin="$runtime/node/bin"
    mkdir -p "$prefix_bin"
    printf '%s\n' '#!/bin/sh' \
        'runtime_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)' \
        'exec "$(cat "$runtime_root/node.external")" "$@"' > "$prefix_bin/node"
    chmod 755 "$prefix_bin/node"
)

confirm_existing_change() {
    action="$1"
    [ -e "$install_dir/devo" ] || return 0
    print_message info "${MUTED}Target installation: ${NC}${install_dir}"
    print_message info "${MUTED}Current version: ${NC}$(installed_devo_version "$install_dir/devo" || printf unknown)"
    node_path="$install_dir/runtime/node/bin/node"
    python_path="$install_dir/runtime/python/bin/python3"
    [ -f "$install_dir/runtime/node.external" ] && node_path="$(cat "$install_dir/runtime/node.external")"
    [ -f "$install_dir/runtime/python.external" ] && python_path="$(cat "$install_dir/runtime/python.external")"
    [ -f "$install_dir/runtime/node.path" ] && node_path="$(cat "$install_dir/runtime/node.path")/bin/node"
    [ -f "$install_dir/runtime/python.path" ] && python_path="$(cat "$install_dir/runtime/python.path")/bin/python3"
    print_message info "${MUTED}Node: ${NC}${node_path}"
    print_message info "${MUTED}Node packages: ${NC}${install_dir}/runtime/node/lib/node_modules"
    print_message info "${MUTED}Python: ${NC}${python_path}"
    print_message info "${MUTED}Python packages: ${NC}${install_dir}/runtime/python-site"
    [ "$assume_yes" = "true" ] || [ "$assume_yes" = "1" ] && return 0
    [ -t 0 ] || die "Cannot confirm the existing installation without a terminal. Re-run with --yes after reviewing the target."
    printf '%s [y/N] ' "$action"
    IFS= read -r answer || answer=""
    case "$answer" in y|Y|yes|YES) return 0 ;; *) die "Cancelled; the existing installation was not changed." ;; esac
}

# Custom install directories can contain other programs; only swap Devo-owned paths.
install_bundle() (
    bundle_source="$1"
    confirm_existing_change "Install or update devo?"
    mkdir -p "$install_dir"
    bundle_stage="$(mktemp -d "$install_dir/.devo-install.XXXXXX")"
    mkdir "$bundle_stage/new" "$bundle_stage/old"
    bundle_changed=""
    bundle_success="false"
    rollback_bundle() {
        if [ "$bundle_success" != "true" ]; then
            for component in $bundle_changed; do
                if [ -e "$install_dir/$component" ]; then rm -r "$install_dir/$component"; fi
                if [ -e "$bundle_stage/old/$component" ]; then mv "$bundle_stage/old/$component" "$install_dir/$component"; fi
            done
        fi
        rm -r "$bundle_stage"
    }
    trap rollback_bundle EXIT
    bundle_components="runtime tui rg"
    if [ -f "$bundle_source/devo-web-mcp" ]; then
        bundle_components="$bundle_components devo-web-mcp"
    fi
    bundle_components="$bundle_components devo"
    for component in $bundle_components; do
        [ -e "$bundle_source/$component" ] || die "Incomplete Devo archive: missing $component."
        cp -R "$bundle_source/$component" "$bundle_stage/new/$component"
    done
    if [ -z "$external_node" ] && [ -f "$install_dir/runtime/node.external" ]; then
        external_node="$(resolve_external_runtime DEVO_NODE "$(cat "$install_dir/runtime/node.external")")"
    fi
    if [ -z "$external_python" ] && [ -f "$install_dir/runtime/python.external" ]; then
        external_python="$(resolve_external_runtime DEVO_PYTHON "$(cat "$install_dir/runtime/python.external")")"
    fi
    prepare_external_runtimes "$bundle_stage/new"
    if [ -f "$bundle_stage/new/runtime/merge-packages.mjs" ]; then
        bundle_node="$bundle_stage/new/runtime/node/bin/node"
        [ -f "$bundle_stage/new/runtime/node.external" ] && bundle_node="$(cat "$bundle_stage/new/runtime/node.external")"
        [ -f "$bundle_stage/new/runtime/node.path" ] && bundle_node="$(cat "$bundle_stage/new/runtime/node.path")/bin/node"
        "$bundle_node" "$bundle_stage/new/runtime/merge-packages.mjs" full-upgrade \
            "$install_dir/runtime" "$bundle_stage/new/runtime" "" "" "" "" "" "" ||
            die "Cannot preserve existing Python and Node packages during upgrade."
    else
        preserve_user_packages "$install_dir" "$bundle_stage/new"
    fi
    validate_package_runtime "$bundle_stage/new"
    ensure_node_command "$bundle_stage/new"
    bundle_complete "$bundle_stage/new" || die "Incomplete Devo archive. Download the complete runtime bundle."
    for component in $bundle_components; do
        if [ -e "$install_dir/$component" ]; then mv "$install_dir/$component" "$bundle_stage/old/$component"; fi
        bundle_changed="$component $bundle_changed"
        mv "$bundle_stage/new/$component" "$install_dir/$component"
    done
    bundle_success="true"
    rm -f "$install_dir/.devo-development"
)

install_from_binary() {
    source_binary="$1"
    [ -f "$source_binary" ] || die "Binary not found at ${source_binary}"
    source_dir="$(dirname "$source_binary")"
    if [ -f "$source_dir/runtime/manifest.json" ]; then
        install_bundle "$source_dir"
    else
        [ -z "$external_node$external_python" ] || die "Custom runtimes require a complete Devo release bundle."
        print_message warning "Installing a development backend only. The terminal UI requires the full release bundle."
        mkdir -p "$install_dir"
        cp "$source_binary" "${install_dir}/${APP}"
        chmod 755 "${install_dir}/${APP}"
        : > "$install_dir/.devo-development"
        if [ "$offline_mode" != "true" ]; then
            install_development_ripgrep
        fi
    fi
}

sha256_file() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print $1}'
    else
        die "SHA-256 verification requires sha256sum or shasum."
    fi
}

verify_archive_checksum() {
    archive_file="$1"
    checksum_file="$2"
    asset_name="$3"
    expected_checksum="$(awk -v name="$asset_name" '$2 == name { print $1; exit }' "$checksum_file")"
    [ "${#expected_checksum}" -eq 64 ] || die "Missing SHA-256 for $asset_name"
    actual_checksum="$(sha256_file "$archive_file")"
    [ "$expected_checksum" = "$actual_checksum" ] || die "Release archive SHA-256 verification failed: $asset_name"
}

cached_runtime() (
    kind="$1"; digest="$2"; asset="$3"; base_url="${DEVO_RUNTIME_BASE_URL:-$4}"
    base_url="${base_url%/}"
    cache="${DEVO_RUNTIME_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/devo/runtimes}"
    mkdir -p "$cache"
    cache="$(cd "$cache" && pwd -P)"
    destination="$cache/$digest"
    lock="$cache/$digest.lock"
    attempts=0
    # `mkdir` is not a portable lock here: uutils coreutils (Ubuntu 26.04)
    # reports a concurrent EEXIST as success, which lets two installers share
    # the lock. Noclobber creation is atomic and fails closed on existing
    # regular lock files and legacy mkdir lock directories; special files
    # differ.
    while ! ( set -C; printf '%s\n' "$$" > "$lock" ) 2>/dev/null; do
        attempts=$((attempts + 1))
        [ "$attempts" -lt 300 ] || die "Timed out waiting for runtime cache lock. If no installer is running, remove the stale lock manually: $lock"
        sleep 1
    done
    stage=""
    cleanup_runtime_lock() {
        # A crash leaves the lock for explicit user cleanup. Only the process
        # that wrote this pid token may release its own lock.
        if [ -f "$lock" ] && [ "$(cat "$lock" 2>/dev/null || true)" = "$$" ]; then
            rm -f "$lock"
        fi
    }
    trap 'if [ -n "$stage" ]; then rm -rf "$stage"; fi; cleanup_runtime_lock' EXIT
    trap 'exit 1' INT TERM
    case "$kind" in node) executable="bin/node" ;; python) executable="bin/python3" ;; esac
    binary="$destination/runtime/$kind/$executable"
    if [ -f "$destination/.complete" ] && [ "$(cat "$destination/.complete")" = "$digest" ] && [ -x "$binary" ] && [ -f "$destination/.binary.sha256" ]; then
        if [ "$(sha256_file "$binary")" = "$(cat "$destination/.binary.sha256")" ]; then
            printf 'Using cached %s runtime.\n' "$kind" >&2
            printf '%s\n' "$destination/runtime/$kind"
            exit 0
        fi
    fi
    stage="$(mktemp -d "$cache/.stage.XXXXXX")"
    printf 'Downloading %s runtime ...\n' "$kind" >&2
    curl -fL --retry 3 --connect-timeout 20 "$base_url/$asset" -o "$stage/pack.tar.gz"
    [ "$(sha256_file "$stage/pack.tar.gz")" = "$digest" ] || die "Runtime SHA-256 verification failed: $asset"
    tar -xzf "$stage/pack.tar.gz" -C "$stage"
    rm "$stage/pack.tar.gz"
    [ -x "$stage/runtime/$kind/$executable" ] || die "Incomplete $kind runtime pack"
    sha256_file "$stage/runtime/$kind/$executable" > "$stage/.binary.sha256"
    printf '%s\n' "$digest" > "$stage/.complete"
    if [ -e "$destination" ]; then mv "$destination" "$(mktemp -d "$cache/.damaged.XXXXXX")/previous"; fi
    mv "$stage" "$destination"
    stage=""
    printf '%s\n' "$destination/runtime/$kind"
)

install_online_packs() (
    index="$1"; base_url="$2"; work="$3"
    awk 'NR==1 {if ($0!="devo-install-v1") exit 1; next}
         NR>1 {if (NF!=3 || $1!=(NR==2?"app":NR==3?"node":"python") || length($2)!=64 || $2!~/^[a-f0-9]+$/ || $3!~/^[a-zA-Z0-9_.-]+[.]tar[.]gz$/) exit 1}
         END {if (NR!=4) exit 1}' "$index" || die "Invalid runtime installation index"
    # Download independent runtimes concurrently; collect both results before
    # installing so no partial application becomes visible after a failure.
    read -r _ node_digest node_asset <<EOF
$(sed -n '3p' "$index")
EOF
    read -r _ python_digest python_asset <<EOF
$(sed -n '4p' "$index")
EOF
    node_pid=""
    python_pid=""
    if [ -z "$external_node" ]; then
        cached_runtime node "$node_digest" "$node_asset" "$base_url" > "$work/node-root" & node_pid=$!
    fi
    if [ -z "$external_python" ]; then
        cached_runtime python "$python_digest" "$python_asset" "$base_url" > "$work/python-root" & python_pid=$!
    fi
    failed=0
    if [ -n "$node_pid" ]; then wait "$node_pid" || failed=1; fi
    if [ -n "$python_pid" ]; then wait "$python_pid" || failed=1; fi
    [ "$failed" -eq 0 ] || die "Runtime installation failed; existing application was preserved."
    read -r _ app_digest app_asset <<EOF
$(sed -n '2p' "$index")
EOF
    curl -fL --retry 3 --connect-timeout 20 "$base_url/$app_asset" -o "$work/app.tar.gz"
    [ "$(sha256_file "$work/app.tar.gz")" = "$app_digest" ] || die "App SHA-256 verification failed"
    mkdir "$work/app"
    tar -xzf "$work/app.tar.gz" -C "$work/app"
    for kind in node python; do
        if [ -f "$work/$kind-root" ]; then cp "$work/$kind-root" "$work/app/runtime/$kind.path"; fi
    done
    install_bundle "$work/app"
)

download_and_install() {
    target="$1"
    version_tag="$2"

    require_command curl "Error: 'curl' is required but not installed."
    require_command tar "Error: 'tar' is required but not installed."
    require_command find "Error: 'find' is required but not installed."

    release_origin="${DEVO_RELEASE_BASE_URL:-https://github.com/${REPO}/releases/download}"
    base_url="${release_origin%/}/${version_tag}"

    print_message info ""
    print_message info "${MUTED}Installing ${NC}${APP} ${MUTED}version: ${NC}${version_tag}"
    print_message info "${MUTED}Target: ${NC}${target}"

    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/${APP}-install.XXXXXX")"
    trap 'rm -rf "$tmp_dir"' EXIT INT TERM

    curl -fsSL --retry 3 "$base_url/SHA256SUMS.txt" -o "$tmp_dir/SHA256SUMS.txt"
    # Public Linux names omit Rust's vendor field. Older releases retain it.
    asset_target="$(printf '%s\n' "$target" | sed 's/-unknown-linux-/-linux-/')"
    if [ "$asset_target" != "$target" ] && ! awk \
        -v index_name="devo-tui-${version_tag}-${asset_target}.install.txt" \
        -v archive="devo-tui-${version_tag}-${asset_target}.tar.gz" \
        '$2 == index_name || $2 == archive { found = 1 } END { exit !found }' "$tmp_dir/SHA256SUMS.txt"; then
        asset_target="$target"
    fi
    archive_name="${APP}-tui-${version_tag}-${asset_target}.tar.gz"
    index_name="devo-tui-${version_tag}-${asset_target}.install.txt"
    status="$(curl -sSL --retry 3 --connect-timeout 20 -o "$tmp_dir/$index_name" -w '%{http_code}' "$base_url/$index_name")"
    case "$status" in
        200)
            verify_archive_checksum "$tmp_dir/$index_name" "$tmp_dir/SHA256SUMS.txt" "$index_name"
            install_online_packs "$tmp_dir/$index_name" "$base_url" "$tmp_dir"
            ;;
        404)
            # Compatibility with releases created before runtime packs.
            curl -fL --retry 3 --progress-bar "$base_url/$archive_name" -o "$tmp_dir/$archive_name"
            verify_archive_checksum "$tmp_dir/$archive_name" "$tmp_dir/SHA256SUMS.txt" "$archive_name"
            tar -xzf "$tmp_dir/$archive_name" -C "$tmp_dir"
            extracted_binary="$(find_extracted_binary "$tmp_dir")"
            install_bundle "$(dirname "$extracted_binary")"
            ;;
        *) die "Failed to fetch runtime installation index (HTTP $status)" ;;
    esac

    rm -rf "$tmp_dir"
    trap - EXIT INT TERM
}

install_development_ripgrep() {
    if [ -x "$install_dir/rg" ]; then return; fi
    require_command curl "Error: 'curl' is required but not installed."
    require_command tar "Error: 'tar' is required but not installed."
    require_command find "Error: 'find' is required but not installed."

    rg_target="$(detect_target)"
    if [ "$rg_target" = "aarch64-unknown-linux-musl" ]; then rg_target="aarch64-unknown-linux-gnu"; fi
    rg_version="$(curl -fsSL https://api.github.com/repos/BurntSushi/ripgrep/releases/latest \
        | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | sed -n '1p')"
    [ -n "$rg_version" ] || die "Failed to resolve the latest ripgrep release version."
    archive_name="ripgrep-${rg_version}-${rg_target}.tar.gz"
    archive_url="https://github.com/BurntSushi/ripgrep/releases/download/${rg_version}/${archive_name}"

    print_message info ""
    print_message info "${MUTED}Installing ripgrep sidecar ${NC}${rg_version}${MUTED} target: ${NC}${rg_target}"

    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/${APP}-rg-install.XXXXXX")"
    trap 'rm -rf "$tmp_dir"' EXIT INT TERM

    curl -fL --progress-bar "$archive_url" -o "$tmp_dir/$archive_name"
    tar -xzf "$tmp_dir/$archive_name" -C "$tmp_dir"

    extracted_binary="$(find_extracted_binary "$tmp_dir" rg)"

    mkdir -p "$install_dir"
    install -m 755 "$extracted_binary" "${install_dir}/rg"

    rm -rf "$tmp_dir"
    trap - EXIT INT TERM
}



installer_asset_dir() {
    dir_name="$(dirname "$0")"
    if ! asset_dir="$(cd "$dir_name" && pwd -P)"; then
        die "Failed to resolve installer asset directory from ${dir_name}"
    fi
    printf '%s\n' "$asset_dir"
}

find_offline_file() {
    asset_dir="$1"
    pattern="$2"

    for candidate in "$asset_dir"/$pattern; do
        if [ -f "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    return 1
}

install_offline_devo() {
    asset_dir="$1"
    target="$2"

    if [ -n "$binary_path" ]; then
        print_message info "${MUTED}Installing ${NC}${APP} ${MUTED}from local binary: ${NC}${binary_path}"
        install_from_binary "$binary_path"
        return
    fi

    if [ -f "${asset_dir}/${APP}" ]; then
        print_message info "${MUTED}Installing ${NC}${APP} ${MUTED}from local binary: ${NC}${asset_dir}/${APP}"
        install_from_binary "${asset_dir}/${APP}"
        return
    fi

    asset_target="$(printf '%s\n' "$target" | sed 's/-unknown-linux-/-linux-/')"
    archive_path="$(find_offline_file "$asset_dir" "${APP}-tui-v*-${asset_target}.tar.gz" || true)"
    if [ -z "$archive_path" ] && [ "$asset_target" != "$target" ]; then
        archive_path="$(find_offline_file "$asset_dir" "${APP}-tui-v*-${target}.tar.gz" || true)"
    fi
    if [ -z "$archive_path" ]; then
        die "Offline devo asset not found. Place ${APP}-tui-*-${asset_target}.tar.gz or ${APP} next to install.sh."
    fi

    require_command tar "Error: 'tar' is required but not installed."
    require_command find "Error: 'find' is required but not installed."

    print_message info "${MUTED}Installing ${NC}${APP} ${MUTED}from offline archive: ${NC}${archive_path}"

    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/${APP}-offline-install.XXXXXX")"
    trap 'rm -rf "$tmp_dir"' EXIT INT TERM

    if [ -f "$asset_dir/SHA256SUMS.txt" ]; then
        verify_archive_checksum "$archive_path" "$asset_dir/SHA256SUMS.txt" "$(basename "$archive_path")"
    fi
    tar -xzf "$archive_path" -C "$tmp_dir"
    extracted_binary="$(find_extracted_binary "$tmp_dir")"
    install_bundle "$(dirname "$extracted_binary")"

    rm -rf "$tmp_dir"
    trap - EXIT INT TERM
}

install_offline_ripgrep_sidecar() {
    asset_dir="$1"

    if [ -x "${install_dir}/rg" ]; then
        print_message info "${MUTED}ripgrep sidecar is already installed at ${NC}${install_dir}/rg"
        return
    fi

    if [ -f "${asset_dir}/rg" ]; then
        print_message info "${MUTED}Installing ripgrep sidecar from ${NC}${asset_dir}/rg"
        mkdir -p "$install_dir"
        install -m 755 "${asset_dir}/rg" "${install_dir}/rg"
        return
    fi

    rg_target="$(detect_target)"
    if [ "$rg_target" = "aarch64-unknown-linux-musl" ]; then rg_target="aarch64-unknown-linux-gnu"; fi
    archive_path="$(find_offline_file "$asset_dir" "ripgrep-*-${rg_target}.tar.gz" || true)"
    if [ -z "$archive_path" ]; then
        die "Offline ripgrep asset not found. Place ripgrep-*-${rg_target}.tar.gz or rg next to install.sh."
    fi

    require_command tar "Error: 'tar' is required but not installed."
    require_command find "Error: 'find' is required but not installed."

    print_message info "${MUTED}Installing ripgrep sidecar from offline archive: ${NC}${archive_path}"

    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/${APP}-offline-rg-install.XXXXXX")"
    trap 'rm -rf "$tmp_dir"' EXIT INT TERM

    tar -xzf "$archive_path" -C "$tmp_dir"
    extracted_binary="$(find_extracted_binary "$tmp_dir" rg)"

    mkdir -p "$install_dir"
    install -m 755 "$extracted_binary" "${install_dir}/rg"

    rm -rf "$tmp_dir"
    trap - EXIT INT TERM
}



apply_offline_packages() {
    kit_dir="$1"
    [ -d "$kit_dir" ] || die "Offline package kit directory not found: $kit_dir"
    [ -x "$install_dir/devo" ] && [ -f "$install_dir/runtime/manifest.json" ] || die "No complete devo installation found at $install_dir"
    for file in devo-packages-v1.txt packages.json merge-packages.mjs SHA256SUMS.txt; do
        [ -f "$kit_dir/$file" ] || die "Offline package kit is missing $file"
    done
    [ "$(sed -n '1p' "$kit_dir/devo-packages-v1.txt")" = "devo-packages-v1" ] || die "Invalid offline package kit header."
    [ "$(awk 'END { print NR }' "$kit_dir/devo-packages-v1.txt")" = "8" ] || die "Offline package kit metadata is incomplete."
    for key in version target node node-abi python node-packages python-packages; do
        [ "$(awk -v key="$key" '$1 == key { count++ } END { print count + 0 }' "$kit_dir/devo-packages-v1.txt")" = "1" ] || die "Offline package kit must contain one '$key' field."
    done
    printf '%s\n' "Existing packages omitted from this update are preserved. Packages selected directly or as dependencies may update existing packages with the same names."
    confirm_existing_change "Apply this offline package kit?"
    verify_archive_checksum "$kit_dir/devo-packages-v1.txt" "$kit_dir/SHA256SUMS.txt" devo-packages-v1.txt
    verify_archive_checksum "$kit_dir/packages.json" "$kit_dir/SHA256SUMS.txt" packages.json
    verify_archive_checksum "$kit_dir/merge-packages.mjs" "$kit_dir/SHA256SUMS.txt" merge-packages.mjs
    kit_version="$(awk '$1 == "version" { print $2 }' "$kit_dir/devo-packages-v1.txt")"
    kit_target="$(awk '$1 == "target" { print $2 }' "$kit_dir/devo-packages-v1.txt")"
    kit_node="$(awk '$1 == "node" { print $2 }' "$kit_dir/devo-packages-v1.txt")"
    kit_node_abi="$(awk '$1 == "node-abi" { print $2 }' "$kit_dir/devo-packages-v1.txt")"
    kit_python="$(awk '$1 == "python" { print $2 }' "$kit_dir/devo-packages-v1.txt")"
    node_packages="$(awk '$1 == "node-packages" { print $2 }' "$kit_dir/devo-packages-v1.txt")"
    python_packages="$(awk '$1 == "python-packages" { print $2 }' "$kit_dir/devo-packages-v1.txt")"
    printf '%s\n' "$kit_version" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.-]+)?$' || die "Invalid package kit devo version."
    printf '%s\n' "$kit_node" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.-]+)?$' || die "Invalid package kit Node version."
    printf '%s\n' "$kit_python" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.-]+)?$' || die "Invalid package kit Python version."
    case "$node_packages:$python_packages" in 0:0|0:1|1:0|1:1) ;; *) die "Invalid package kit package flags." ;; esac
    case "$kit_node_abi" in none|*[!0-9]*|'') [ "$kit_node_abi" = "none" ] || die "Invalid package kit Node ABI." ;; esac
    installed_version="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$install_dir/runtime/manifest.json")"
    installed_target="$(sed -n 's/^[[:space:]]*"target":[[:space:]]*"\([^"]*\)".*/\1/p' "$install_dir/runtime/manifest.json")"
    [ "$kit_version" = "$(normalize_version "$installed_version")" ] || die "Package kit targets devo $kit_version, but this installation is devo $(normalize_version "$installed_version"). Prepare a full offline upgrade kit."
    [ "$kit_target" = "$installed_target" ] || die "Package kit target $kit_target does not match this installation target $installed_target."
    target_ext=".tar.gz"
    if [ "$kit_target" = *windows-msvc ]; then target_ext=".zip"; fi
    site_archive="$kit_dir/python-site$target_ext"
    node_archive="$kit_dir/node-global$target_ext"
    [ -f "$site_archive" ] && [ -f "$node_archive" ] || die "Offline package kit does not contain both package trees."
    verify_archive_checksum "$site_archive" "$kit_dir/SHA256SUMS.txt" "$(basename "$site_archive")"
    verify_archive_checksum "$node_archive" "$kit_dir/SHA256SUMS.txt" "$(basename "$node_archive")"
    node_executable="$install_dir/runtime/node/bin/node"
    [ -f "$install_dir/runtime/node.external" ] && node_executable="$(cat "$install_dir/runtime/node.external")"
    [ -f "$install_dir/runtime/node.path" ] && node_executable="$(cat "$install_dir/runtime/node.path")/bin/node"
    unset NODE_OPTIONS NODE_PATH
    if [ "$node_packages" = "1" ]; then
        actual_node_major="$("$node_executable" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
        expected_node_major="${kit_node%%.*}"
        [ "$actual_node_major" = "$expected_node_major" ] || die "Node package kit requires Node.js $expected_node_major, but the selected runtime reports $actual_node_major. Prepare the package kit for this runtime."
        actual_node_abi="$("$node_executable" -p 'process.versions.modules' 2>/dev/null || true)"
        [ -n "$kit_node_abi" ] && [ "$actual_node_abi" = "$kit_node_abi" ] || die "Node package kit ABI $kit_node_abi does not match the selected Node.js ABI $actual_node_abi. Prepare the package kit for this runtime."
    fi
    if [ "$python_packages" = "1" ]; then
        python_executable="$install_dir/runtime/python/bin/python3"
        [ -f "$install_dir/runtime/python.external" ] && python_executable="$(cat "$install_dir/runtime/python.external")"
        [ -f "$install_dir/runtime/python.path" ] && python_executable="$(cat "$install_dir/runtime/python.path")/bin/python3"
        actual_python_minor="$("$python_executable" -c 'import sys; print("%s.%s" % sys.version_info[:2])' 2>/dev/null || true)"
        expected_python_minor="$(printf '%s' "$kit_python" | awk -F. '{print $1 "." $2}')"
        [ "$actual_python_minor" = "$expected_python_minor" ] || die "Python package kit requires Python $expected_python_minor, but the selected runtime reports $actual_python_minor. Prepare the package kit for this runtime."
    fi
    if ! "$node_executable" -e '
const fs = require("node:fs");
const [path, hasNode, hasPython] = process.argv.slice(1);
const value = JSON.parse(fs.readFileSync(path, "utf8"));
const python = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9_,.-]+\])?==[A-Za-z0-9][A-Za-z0-9.+!-]*$/;
const node = /^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+@(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
if (value.schema !== 1 || !Array.isArray(value.python) || !Array.isArray(value.node)
    || value.python.some(item => typeof item !== "string" || !python.test(item) || /[xX*]/.test(item.split("==")[1]))
    || value.node.some(item => typeof item !== "string" || !node.test(item))
    || Number(value.node.length > 0) !== Number(hasNode) || Number(value.python.length > 0) !== Number(hasPython)) process.exit(1);
console.log("devo-packages-valid");
' "$kit_dir/packages.json" "$node_packages" "$python_packages" 2>/dev/null | grep -qx "devo-packages-valid"; then
        die "Offline package manifest is invalid or does not match its metadata."
    fi

    package_stage="$(mktemp -d "$install_dir/.devo-packages.XXXXXX")"
    package_success="false"
    package_changed=""
    rollback_packages() {
        if [ "$package_success" != "true" ]; then
            for component in $package_changed; do
                if [ -e "$install_dir/$component" ]; then rm -rf "$install_dir/$component"; fi
                if [ -e "$package_stage/old/$component" ]; then mv "$package_stage/old/$component" "$install_dir/$component"; fi
            done
        fi
        rm -rf "$package_stage"
    }
    trap rollback_packages EXIT
    trap 'exit 1' HUP INT TERM
    mkdir -p "$package_stage/extracted" "$package_stage/new/runtime" "$package_stage/old"
    require_command tar "Error: 'tar' is required to apply an offline package kit."
    for archive in "$site_archive" "$node_archive"; do
        tar_entries="$(tar -tzf "$archive")" || die "Cannot read offline package archive: $(basename "$archive")"
        archive_root="$(basename "$archive" .tar.gz)"
        if ! printf '%s\n' "$tar_entries" | awk -v root="$archive_root" 'BEGIN { ok = 1 } { if ($0 ~ /^\//) ok = 0; n = split($0, part, "/"); if (part[1] != root) ok = 0; for (i = 1; i <= n; i++) if (part[i] == "..") ok = 0 } END { exit !ok }'; then
            die "Offline package archive contains an unsafe path: $(basename "$archive")"
        fi
    done
    tar -xzf "$site_archive" -C "$package_stage/extracted"
    tar -xzf "$node_archive" -C "$package_stage/extracted"
    [ -d "$package_stage/extracted/python-site" ] && [ -d "$package_stage/extracted/node-global" ] || die "Offline package kit archives are incomplete."
    if [ "$python_packages" = "1" ]; then
        [ -n "$(find "$package_stage/extracted/python-site" -type f -print -quit)" ] || die "Offline package kit contains no Python package files."
    fi
    if [ "$node_packages" = "1" ]; then
        [ -d "$package_stage/extracted/node-global/lib/node_modules" ] || die "Offline package kit is missing its Node global modules."
    fi
    "$node_executable" "$kit_dir/merge-packages.mjs" package-kit \
        "$install_dir/runtime" "$package_stage/new/runtime" \
        "$package_stage/extracted/python-site" "$package_stage/extracted/node-global" \
        "$kit_dir/packages.json" "$kit_node" "$kit_node_abi" "$kit_python" ||
        die "Cannot merge offline package kit with the installed package trees."

    for component in runtime/python-site runtime/node runtime/packages.json runtime/packages-runtime.json; do
        mkdir -p "$package_stage/old/$(dirname "$component")"
        if [ -e "$install_dir/$component" ]; then mv "$install_dir/$component" "$package_stage/old/$component"; fi
        package_changed="$component $package_changed"
        mv "$package_stage/new/$component" "$install_dir/$component"
    done
    ensure_node_command "$install_dir"
    package_success="true"
    rm -rf "$package_stage"
    trap - EXIT INT TERM
    print_message info "Updated agent Python and Node packages at $install_dir."
}

print_banner() {
    printf '\n'
    printf '%b%s%b\n' "$MUTED" "██████╗  ███████╗██╗   ██╗ ██████╗" "$NC"
    printf '%b%s%b\n' "$MUTED" "██╔══██╗ ██╔════╝██║   ██║██╔═══██╗" "$NC"
    printf '%b%s%b\n' "$MUTED" "██║  ██║ █████╗  ██║   ██║██║   ██║" "$NC"
    printf '%b%s%b\n' "$MUTED" "██║  ██║ ██╔══╝  ╚██╗ ██╔╝██║   ██║" "$NC"
    printf '%b%s%b\n' "$MUTED" "██████╔╝ ███████╗ ╚████╔╝ ╚██████╔╝" "$NC"
    printf '%b%s%b\n' "$MUTED" "╚═════╝  ╚══════╝  ╚═══╝   ╚═════╝" "$NC"
    printf '\n'
}

main() {
    print_banner

    if [ -n "$package_bundle_dir" ]; then
        apply_offline_packages "$package_bundle_dir"
    elif [ "$offline_mode" = "true" ]; then
        asset_dir="$(installer_asset_dir)"
        print_message info "${MUTED}Offline asset directory: ${NC}${asset_dir}"
        target="$(detect_target)"
        install_offline_devo "$asset_dir" "$target"
        if [ ! -f "$install_dir/runtime/manifest.json" ]; then install_offline_ripgrep_sidecar "$asset_dir"; fi
    elif [ -n "$binary_path" ]; then
        print_message info ""
        print_message info "${MUTED}Installing ${NC}${APP} ${MUTED}from local binary: ${NC}${binary_path}"
        install_from_binary "$binary_path"
    else
        target="$(detect_target)"

        if [ -z "$requested_version" ]; then
            version_tag="$(resolve_latest_version)"
        else
            version_tag="$(normalize_version "$requested_version")"
        fi

        print_version_transition "$version_tag"
        check_version "$version_tag"
        if [ "$skip_app_install" != "true" ]; then
            download_and_install "$target" "$version_tag"
        fi
    fi

    print_path_hint "$install_dir"

    if [ "$no_modify_path" != "true" ] && [ -n "${GITHUB_ACTIONS:-}" ] && [ "$GITHUB_ACTIONS" = "true" ] && [ -n "${GITHUB_PATH:-}" ]; then
        printf '%s\n' "$install_dir" >> "$GITHUB_PATH"
        print_message info "${MUTED}Added ${NC}${install_dir}${MUTED} to \$GITHUB_PATH${NC}"
    fi

    print_message info "${MUTED}${APP} is ready.${NC}"
    print_message info ""
    print_message info "  cd <project>    ${MUTED}# open your workspace${NC}"
    print_message info "  devo            ${MUTED}# first-run setup${NC}"
    print_message info ""
    print_message info "${MUTED}Docs: ${NC}https://github.com/${REPO}#readme"
}

if ! can_install_to_dir "$install_dir"; then
    die "Install directory is not writable or cannot be created: ${install_dir}"
fi

case "$install_dir" in /*) ;; *) install_dir="$(pwd -P)/$install_dir" ;; esac
if [ -d "$install_dir" ]; then install_dir="$(cd "$install_dir" && pwd -P)"; fi
external_node="$(resolve_external_runtime DEVO_NODE "${DEVO_NODE:-}")"
external_python="$(resolve_external_runtime DEVO_PYTHON "${DEVO_PYTHON:-}")"

main
