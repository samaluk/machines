# Builds and tests the Linux x86-64 release, natively or cross-compiling from arm64.
FROM debian:trixie-slim
RUN if [ "$(dpkg --print-architecture)" = amd64 ]; then libc=libc6-dev; else libc=libc6-dev-amd64-cross; fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git procps python3 clang-19 lld-19 gcc-x86-64-linux-gnu "$libc" \
 && ln -s /usr/bin/clang-19 /usr/local/bin/clang \
 && ln -s /usr/bin/ld.lld-19 /usr/local/bin/ld.lld \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; version=0.0.28; \
 case "$(dpkg --print-architecture)" in \
  amd64) host=linux-x86_64 sum=6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b ;; \
  arm64) host=linux-arm64 sum=657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce ;; \
 esac; \
 curl -fsSLo /tmp/blood.tar.gz "https://github.com/anomalyco/blood/releases/download/v$version/blood-$version-$host.tar.gz"; \
 echo "$sum  /tmp/blood.tar.gz" | sha256sum -c -; \
 mkdir /opt/blood; tar -xzf /tmp/blood.tar.gz -C /opt/blood; rm /tmp/blood.tar.gz
RUN useradd --create-home builder
USER builder
ENV PATH=/opt/blood:/usr/local/bin:/usr/bin:/bin
