# httpd

Minimal local-network HTTP+HTTPS server with mkcert onboarding.

## Features
- HTTP on port `80` and HTTPS on port `443`
- Dynamic grid index for `/Users/Shared/https`
- CA download endpoints: `/ca`, `/ca.cer`, `/ca.pem`
- Diagnostics: `/help`, `/trust-check`
- Service actions: `/restart`, `/uninstall`

## Usage
Run once as your normal user:

```sh
node httpd.js
```

The installer will:
- discover host/IP
- generate certs with `mkcert`
- install a launchd/systemd daemon

## Runtime Files
Generated files are stored in `./tmp` and are gitignored.
