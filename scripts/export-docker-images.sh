#!/usr/bin/env bash
# Build and export Gitea Mirror Docker image archives for one or more platforms
# without leaving temporary images in the local Docker daemon.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

read_package_version() {
  local pkg="${ROOT_DIR}/package.json"
  if [ -f "$pkg" ]; then
    sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$pkg" | head -n 1
  fi
}

DEFAULT_VERSION="$(read_package_version)"
DEFAULT_VERSION="${DEFAULT_VERSION:-latest}"

IMAGE_NAME="${DOCKER_IMAGE:-gitea-mirror}"
IMAGE_TAG="${DOCKER_TAG:-${DEFAULT_VERSION}}"
PLATFORMS="${DOCKER_PLATFORMS:-linux/amd64,linux/arm64}"
OUTPUT_DIR="${ROOT_DIR}/dist-images"
FORMAT="docker"
COMPRESS=false
WRITE_CHECKSUM=true
ARCH_TAG=false
BUILDER=""
NO_CACHE=false
DRY_RUN=false
DOCKERFILE="${ROOT_DIR}/Dockerfile"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Build and export Docker image archive files for multiple platforms using docker buildx.

Options:
  -p, --platforms <list>    Comma-separated platforms (default: linux/amd64,linux/arm64)
                            Shorthands like "amd64,arm64" are expanded to "linux/amd64,linux/arm64".
  -i, --image <name>        Image repository name (default: ${IMAGE_NAME})
  -t, --tag <tag>           Image tag (default: ${IMAGE_TAG})
      --arch-tag            Tag per-platform images as <image>:<tag>-<arch> instead of <image>:<tag>
  -o, --output-dir <dir>    Directory to write exported files (default: ./dist-images)
  -f, --format <docker|oci> Archive format (default: docker)
                            - docker: one "docker load"-compatible .tar per platform
                            - oci:    one combined multi-platform OCI .tar archive
  -z, --gzip                Compress exported .tar archives into .tar.gz
      --no-checksum         Do not generate .sha256 checksum files
  -b, --builder <name>      Explicit docker buildx builder name
      --no-cache            Build without using Docker build cache
      --dry-run             Print planned build commands and output paths without building
  -h, --help                Show this help message

Examples:
  # Export separate docker-loadable tar files for linux/amd64 and linux/arm64
  ./scripts/export-docker-images.sh

  # Export compressed archives with custom image name and tag
  ./scripts/export-docker-images.sh -i myorg/gitea-mirror -t v3.69.0 -z

  # Export only linux/amd64 to ./release
  ./scripts/export-docker-images.sh -p linux/amd64 -o ./release

  # Export a single combined multi-platform OCI archive
  ./scripts/export-docker-images.sh -f oci -z
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -p|--platforms)
      [ $# -ge 2 ] || { echo "Error: $1 requires a value" >&2; exit 1; }
      PLATFORMS="$2"
      shift 2
      ;;
    -i|--image)
      [ $# -ge 2 ] || { echo "Error: $1 requires a value" >&2; exit 1; }
      IMAGE_NAME="$2"
      shift 2
      ;;
    -t|--tag)
      [ $# -ge 2 ] || { echo "Error: $1 requires a value" >&2; exit 1; }
      IMAGE_TAG="$2"
      shift 2
      ;;
    --arch-tag)
      ARCH_TAG=true
      shift
      ;;
    -o|--output-dir)
      [ $# -ge 2 ] || { echo "Error: $1 requires a value" >&2; exit 1; }
      OUTPUT_DIR="$2"
      shift 2
      ;;
    -f|--format)
      [ $# -ge 2 ] || { echo "Error: $1 requires a value" >&2; exit 1; }
      FORMAT="$2"
      shift 2
      ;;
    -z|--gzip)
      COMPRESS=true
      shift
      ;;
    --no-checksum)
      WRITE_CHECKSUM=false
      shift
      ;;
    -b|--builder)
      [ $# -ge 2 ] || { echo "Error: $1 requires a value" >&2; exit 1; }
      BUILDER="$2"
      shift 2
      ;;
    --no-cache)
      NO_CACHE=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Run '$(basename "$0") --help' for usage." >&2
      exit 1
      ;;
  esac
done

if [ "$FORMAT" != "docker" ] && [ "$FORMAT" != "oci" ]; then
  echo "Error: --format must be 'docker' or 'oci' (got '${FORMAT}')" >&2
  exit 1
fi

if [ ! -f "$DOCKERFILE" ]; then
  echo "Error: Dockerfile not found at ${DOCKERFILE}" >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker CLI not found in PATH" >&2
  exit 1
fi

normalize_platform() {
  local raw="$1"
  raw="$(printf '%s' "$raw" | tr -d '[:space:]')"
  if [ -z "$raw" ]; then
    return 0
  fi
  case "$raw" in
    */*)
      printf '%s' "$raw"
      ;;
    *)
      printf 'linux/%s' "$raw"
      ;;
  esac
}

sanitize_filename_part() {
  printf '%s' "$1" | tr '/:' '--'
}

sha256_file() {
  local file="$1"
  local dir base
  dir="$(dirname "$file")"
  base="$(basename "$file")"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$dir" && sha256sum "$base" > "${base}.sha256")
  elif command -v shasum >/dev/null 2>&1; then
    (cd "$dir" && shasum -a 256 "$base" > "${base}.sha256")
  else
    echo "Warning: neither sha256sum nor shasum found; skipping checksum for ${base}" >&2
  fi
}

compress_tar() {
  local tar_path="$1"
  local gz_path="${tar_path}.gz"
  if command -v pigz >/dev/null 2>&1; then
    pigz -f "$tar_path"
  else
    gzip -f "$tar_path"
  fi
  printf '%s' "$gz_path"
}

# Parse and normalize platform list.
PLATFORM_LIST=()
IFS=',' read -r -a RAW_PLATFORMS <<< "$PLATFORMS"
for item in "${RAW_PLATFORMS[@]}"; do
  normalized="$(normalize_platform "$item")"
  if [ -n "$normalized" ]; then
    PLATFORM_LIST+=("$normalized")
  fi
done

if [ "${#PLATFORM_LIST[@]}" -eq 0 ]; then
  echo "Error: at least one platform must be specified" >&2
  exit 1
fi

# Check whether the active buildx builder advertises every requested platform.
check_builder_platforms() {
  local inspect_cmd=(docker buildx inspect)
  if [ -n "$BUILDER" ]; then
    inspect_cmd+=("$BUILDER")
  fi
  local info
  if ! info="$("${inspect_cmd[@]}" 2>/dev/null)"; then
    echo "Warning: could not inspect buildx builder; continuing anyway." >&2
    return 0
  fi

  local supported_line
  supported_line="$(printf '%s\n' "$info" | sed -n 's/^[[:space:]]*Platforms:[[:space:]]*//p' | tr '\n' ',')"
  if [ -z "$supported_line" ]; then
    return 0
  fi

  local missing=()
  local plat
  for plat in "${PLATFORM_LIST[@]}"; do
    case ",${supported_line}," in
      *"${plat}"*)
        ;;
      *)
        missing+=("$plat")
        ;;
    esac
  done

  if [ "${#missing[@]}" -gt 0 ]; then
    echo "Warning: active buildx builder may not advertise: ${missing[*]}" >&2
    echo "If cross-platform emulation is missing, enable binfmt/QEMU first, for example:" >&2
    echo "  docker run --privileged --rm tonistiigi/binfmt --install all" >&2
  fi
}

SAFE_IMAGE="$(sanitize_filename_part "$IMAGE_NAME")"
SAFE_TAG="$(sanitize_filename_part "$IMAGE_TAG")"

build_base_args() {
  BUILD_ARGS=(docker buildx build)
  if [ -n "$BUILDER" ]; then
    BUILD_ARGS+=(--builder "$BUILDER")
  fi
  if [ "$NO_CACHE" = true ]; then
    BUILD_ARGS+=(--no-cache)
  fi
  BUILD_ARGS+=(-f "$DOCKERFILE")
}

print_cmd() {
  printf '  '
  printf '%q ' "$@"
  printf '\n'
}

if [ "$DRY_RUN" = false ]; then
  mkdir -p "$OUTPUT_DIR"
  check_builder_platforms
fi

EXPORTED_FILES=()

if [ "$FORMAT" = "oci" ]; then
  JOINED_PLATFORMS="$(IFS=','; echo "${PLATFORM_LIST[*]}")"
  OUT_TAR="${OUTPUT_DIR}/${SAFE_IMAGE}-${SAFE_TAG}-multiarch-oci.tar"
  FULL_REF="${IMAGE_NAME}:${IMAGE_TAG}"

  build_base_args
  BUILD_ARGS+=(
    --platform "$JOINED_PLATFORMS"
    -t "$FULL_REF"
    --output "type=oci,dest=${OUT_TAR}"
    "$ROOT_DIR"
  )

  echo "Exporting multi-platform OCI archive (${JOINED_PLATFORMS}) -> ${OUT_TAR}"
  if [ "$DRY_RUN" = true ]; then
    print_cmd "${BUILD_ARGS[@]}"
    FINAL_PATH="$OUT_TAR"
    [ "$COMPRESS" = true ] && FINAL_PATH="${OUT_TAR}.gz"
    EXPORTED_FILES+=("$FINAL_PATH")
  else
    "${BUILD_ARGS[@]}"
    FINAL_PATH="$OUT_TAR"
    if [ "$COMPRESS" = true ]; then
      echo "Compressing ${OUT_TAR}..."
      FINAL_PATH="$(compress_tar "$OUT_TAR")"
    fi
    if [ "$WRITE_CHECKSUM" = true ]; then
      sha256_file "$FINAL_PATH"
    fi
    EXPORTED_FILES+=("$FINAL_PATH")
  fi
else
  for plat in "${PLATFORM_LIST[@]}"; do
    SAFE_PLAT="$(sanitize_filename_part "$plat")"
    ARCH_SUFFIX="${plat#*/}"
    ARCH_SUFFIX="$(sanitize_filename_part "$ARCH_SUFFIX")"
    OUT_TAR="${OUTPUT_DIR}/${SAFE_IMAGE}-${SAFE_TAG}-${SAFE_PLAT}.tar"
    if [ "$ARCH_TAG" = true ]; then
      FULL_REF="${IMAGE_NAME}:${IMAGE_TAG}-${ARCH_SUFFIX}"
    else
      FULL_REF="${IMAGE_NAME}:${IMAGE_TAG}"
    fi

    build_base_args
    BUILD_ARGS+=(
      --platform "$plat"
      -t "$FULL_REF"
      --output "type=docker,dest=${OUT_TAR}"
      "$ROOT_DIR"
    )

    echo "Exporting ${plat} (${FULL_REF}) -> ${OUT_TAR}"
    if [ "$DRY_RUN" = true ]; then
      print_cmd "${BUILD_ARGS[@]}"
      FINAL_PATH="$OUT_TAR"
      [ "$COMPRESS" = true ] && FINAL_PATH="${OUT_TAR}.gz"
      EXPORTED_FILES+=("$FINAL_PATH")
    else
      "${BUILD_ARGS[@]}"
      FINAL_PATH="$OUT_TAR"
      if [ "$COMPRESS" = true ]; then
        echo "Compressing ${OUT_TAR}..."
        FINAL_PATH="$(compress_tar "$OUT_TAR")"
      fi
      if [ "$WRITE_CHECKSUM" = true ]; then
        sha256_file "$FINAL_PATH"
      fi
      EXPORTED_FILES+=("$FINAL_PATH")
    fi
  done
fi

echo
if [ "$DRY_RUN" = true ]; then
  echo "Dry run complete. Planned output file(s):"
  for file in "${EXPORTED_FILES[@]}"; do
    echo "  - ${file}"
  done
else
  echo "Export complete:"
  for file in "${EXPORTED_FILES[@]}"; do
    size="$(du -h "$file" | awk '{print $1}')"
    echo "  - ${file} (${size})"
    if [ "$WRITE_CHECKSUM" = true ] && [ -f "${file}.sha256" ]; then
      echo "    checksum: ${file}.sha256"
    fi
  done
  echo
  if [ "$FORMAT" = "docker" ]; then
    echo "Load an exported archive on a target host with:"
    echo "  docker load -i <archive-file>"
  fi
fi
