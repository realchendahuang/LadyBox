#!/bin/bash

# SPDX-FileCopyrightText: Copyright The Lima Authors
# SPDX-License-Identifier: Apache-2.0

set -eux -o pipefail

# Do nothing on OpenRC systems (e.g., Alpine Linux)
if [[ -f /sbin/openrc-run ]]; then
	exit 0
fi

# It depends on systemd-resolved
command -v systemctl >/dev/null 2>&1 || exit 0
command -v resolvectl >/dev/null 2>&1 || exit 0

# Disable mDNS/LLMNR resolution globally to prevent local multicast hostname leaks.
disable_mdns_conf_path=/etc/systemd/resolved.conf.d/00-lima-enable-mdns.conf
disable_mdns_conf_content="[Resolve]
MulticastDNS=no
LLMNR=no
"
if [ "$(echo "${disable_mdns_conf_content}" | sha256sum)" != "$(sha256sum <"${disable_mdns_conf_path}" 2>/dev/null)" ]; then
	mkdir -p "$(dirname "${disable_mdns_conf_path}")"
	echo "${disable_mdns_conf_content}" >"${disable_mdns_conf_path}"
	systemctl daemon-reload
	systemctl restart systemd-resolved.service
fi

for iface in $(resolvectl status | sed -n -E 's/^Link +[0-9]+ \(([^)]+)\)/\1/p'); do
	resolvectl mdns "${iface}" no || true
	resolvectl llmnr "${iface}" no || true
done
