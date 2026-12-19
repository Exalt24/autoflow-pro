# One Ubuntu machine run by systemd, shaped like the mini PC a site would have:
# a virtual display, a persistent Chromium with a debugging port, the node agent,
# and libvirt with QEMU for the guests the machine manages.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    container=docker \
    PLAYWRIGHT_BROWSERS_PATH=/opt/pw

RUN apt-get update && apt-get install -y --no-install-recommends \
      systemd systemd-sysv dbus ca-certificates curl gnupg procps iproute2 \
      xvfb xauth \
      qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --system --create-home --shell /usr/sbin/nologin fleet

WORKDIR /opt/fleet
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && npx playwright-core install --with-deps chromium \
    && ln -s "$(find /opt/pw -type f -name chrome | head -1)" /usr/local/bin/fleet-chromium \
    && chmod -R a+rX /opt/pw \
    && rm -rf /var/lib/apt/lists/*

COPY src ./src
COPY fixtures ./fixtures
COPY systemd/ /etc/systemd/system/
COPY libvirt/ /opt/fleet/libvirt/

# a small Linux guest for libvirt to run: Alpine's netboot kernel and initramfs
RUN mkdir -p /var/lib/fleet-guest \
    && curl -fsSL -o /var/lib/fleet-guest/vmlinuz-virt https://dl-cdn.alpinelinux.org/alpine/latest-stable/releases/x86_64/netboot/vmlinuz-virt \
    && curl -fsSL -o /var/lib/fleet-guest/initramfs-virt https://dl-cdn.alpinelinux.org/alpine/latest-stable/releases/x86_64/netboot/initramfs-virt \
    && chmod -R a+rX /var/lib/fleet-guest

# remote management: key only SSH, the way an operator would reach the machine
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && printf 'PasswordAuthentication no\nPermitRootLogin prohibit-password\nPubkeyAuthentication yes\n' > /etc/ssh/sshd_config.d/10-fleet.conf

RUN systemctl enable xvfb.service chromium.service fixture-site.service node-agent.service libvirtd.service ssh.service \
    && systemd-analyze verify /etc/systemd/system/xvfb.service /etc/systemd/system/chromium.service \
         /etc/systemd/system/fixture-site.service /etc/systemd/system/node-agent.service

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
