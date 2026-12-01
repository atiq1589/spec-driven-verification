#!/usr/bin/env bash
# Fetch the tools this repo needs. Idempotent; safe to re-run.
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p .tools

TLA_JAR=".tools/tla2tools.jar"
if [ ! -f "$TLA_JAR" ]; then
  echo "== fetching TLA+ tools"
  curl -sSL -o "$TLA_JAR" \
    https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
fi

FIZZ_VERSION="v0.5.4"
if [ ! -x ".tools/fizzbee/fizz" ]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64)  FIZZ_PKG="macos_arm" ;;
    Darwin-x86_64) FIZZ_PKG="macos_x86" ;;
    Linux-aarch64) FIZZ_PKG="linux_arm" ;;
    Linux-x86_64)  FIZZ_PKG="linux_x86" ;;
    *) echo "unsupported platform for FizzBee" >&2; exit 1 ;;
  esac
  echo "== fetching FizzBee ($FIZZ_PKG)"
  curl -sSL -o /tmp/fizzbee.tgz \
    "https://github.com/fizzbee-io/fizzbee/releases/download/${FIZZ_VERSION}/fizzbee-${FIZZ_VERSION}-${FIZZ_PKG}.tar.gz"
  mkdir -p .tools/fizzbee
  tar -xzf /tmp/fizzbee.tgz -C .tools/fizzbee --strip-components=1
fi

echo "== installing Quint"
npm install --silent

# Apalache: `quint verify` downloads it with Node's fetch, which fails behind
# some corporate proxies/TLS setups. Pre-place it where Quint looks instead.
APALACHE_VERSION="0.62.4"
APALACHE_DIR="$HOME/.quint/apalache-dist-${APALACHE_VERSION}/apalache"
if [ ! -x "$APALACHE_DIR/bin/apalache-mc" ]; then
  echo "== fetching Apalache ${APALACHE_VERSION}"
  curl -sSL -o /tmp/apalache.tgz \
    "https://github.com/apalache-mc/apalache/releases/download/v${APALACHE_VERSION}/apalache.tgz"
  mkdir -p "$HOME/.quint/apalache-dist-${APALACHE_VERSION}"
  tar -xzf /tmp/apalache.tgz -C "$HOME/.quint/apalache-dist-${APALACHE_VERSION}"
fi

echo "== tools ready"
