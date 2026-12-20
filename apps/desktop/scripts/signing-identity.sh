#!/bin/bash
# Creates, once, the self-signed code-signing identity every Alter build is signed with.
# macOS keys privacy permissions (TCC) to the signing certificate, so keeping one certificate
# means updates keep the user's grants. It is not trusted by Gatekeeper; users approve the first launch.
#
# Kept in its own keychain outside the repo so signing never prompts and the login keychain is untouched.
# Back up ~/.alter-signing: losing it means users re-grant permissions once after the next update.
set -eu
umask 077

dir=${ALTER_SIGNING_DIR:-$HOME/.alter-signing}
keychain="$dir/alter-signing.keychain-db"
name="Alter Self-Signed"
mkdir -p "$dir"

if [[ -f $keychain ]]; then
  printf '%s\n' "签名身份已存在：$keychain"
else
  [[ -f $dir/password ]] || openssl rand -hex 24 > "$dir/password"
  password=$(cat "$dir/password")
  temp=$(mktemp -d)
  trap 'rm -rf -- "$temp"' EXIT
  cat > "$temp/cert.conf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$temp/cert.conf" \
    -keyout "$temp/key.pem" -out "$temp/cert.pem" 2>/dev/null
  # -legacy keeps the PKCS#12 readable by macOS security on OpenSSL 3.
  openssl pkcs12 -export -legacy -inkey "$temp/key.pem" -in "$temp/cert.pem" -name "$name" \
    -out "$temp/identity.p12" -passout "pass:$password" 2>/dev/null ||
    openssl pkcs12 -export -inkey "$temp/key.pem" -in "$temp/cert.pem" -name "$name" \
      -out "$temp/identity.p12" -passout "pass:$password"
  security create-keychain -p "$password" "$keychain"
  security set-keychain-settings "$keychain"
  security import "$temp/identity.p12" -k "$keychain" -P "$password" -T /usr/bin/codesign
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
  printf '%s\n' "已创建签名身份：$keychain"
fi

security unlock-keychain -p "$(cat "$dir/password")" "$keychain"
security find-certificate -c "$name" -Z "$keychain" | awk '/SHA-1/ { print "证书 SHA-1：" $3 }'
