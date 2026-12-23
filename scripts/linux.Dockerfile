# Builds and tests the Linux x86-64 release, natively or cross-compiling from arm64.
# Blood 0.0.19 needs a Clang that declares its own intrinsics (anomalyco/blood#1135).
FROM debian:trixie-slim
RUN if [ "$(dpkg --print-architecture)" = amd64 ]; then libc=libc6-dev; else libc=libc6-dev-amd64-cross; fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git procps python3 clang-19 lld-19 gcc-x86-64-linux-gnu "$libc" \
 && ln -s /usr/bin/clang-19 /usr/local/bin/clang \
 && ln -s /usr/bin/ld.lld-19 /usr/local/bin/ld.lld \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; version=0.0.19; \
 case "$(dpkg --print-architecture)" in \
  amd64) host=linux-x86_64 sum=1ed9c1a22f26a5de04901a0cd2ac4e5dc86fc74dc1151231d30cc01f88a1b9c8 ;; \
  arm64) host=linux-arm64 sum=248d179c4d42c238a05ab8508b5de2c9ee32782290532274e8056393e46d1e90 ;; \
 esac; \
 curl -fsSLo /tmp/blood.tar.gz "https://github.com/anomalyco/blood/releases/download/v$version/blood-$version-$host.tar.gz"; \
 echo "$sum  /tmp/blood.tar.gz" | sha256sum -c -; \
 mkdir /opt/blood; tar -xzf /tmp/blood.tar.gz -C /opt/blood; rm /tmp/blood.tar.gz
RUN useradd --create-home builder
USER builder
ENV PATH=/opt/blood:/usr/local/bin:/usr/bin:/bin
