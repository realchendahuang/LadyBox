# A virtual output shared by Cage applications. No hardware or microphone
# modules are loaded, and the PulseAudio protocol is Unix-socket only.
if ! command -v pulseaudio >/dev/null || ! command -v parec >/dev/null; then
  sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get -o DPkg::Lock::Timeout=60 update </dev/null
  sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get -o DPkg::Lock::Timeout=60 install -y --no-install-recommends pulseaudio pulseaudio-utils </dev/null
fi
getent group ws-audio >/dev/null || sudo groupadd --system ws-audio
sudo usermod -a -G ws-audio devuser
sudo usermod -a -G ws-audio webuser
sudo install -d -m 0755 /etc/workbench /etc/pulse/client.conf.d
sudo tee /etc/pulse/client.conf.d/99-workbench.conf >/dev/null <<'CLIENT'
default-server = unix:/run/ws-audio/native
autospawn = no
CLIENT
sudo tee /etc/workbench/audio.pa >/dev/null <<'PULSE'
load-module module-null-sink sink_name=ws_audio_out rate=48000 channels=2 format=s16le sink_properties=device.description=Audio
load-module module-native-protocol-unix socket=/run/ws-audio/native auth-anonymous=0 auth-cookie-enabled=0 auth-group-enable=1 auth-group=ws-audio
set-default-sink ws_audio_out
set-default-source ws_audio_out.monitor
PULSE
if cage_is_ubuntu; then
  # snapd gives Chromium a private mount namespace. Publish the same sink
  # through a group-authenticated socket inside chromium's common data.
  sudo install -d -m 0750 -o devuser -g ws-audio /var/snap/chromium/common/audio
  printf '%s\n' 'load-module module-native-protocol-unix socket=/var/snap/chromium/common/audio/native auth-anonymous=0 auth-cookie-enabled=0 auth-group-enable=1 auth-group=ws-audio' | sudo tee -a /etc/workbench/audio.pa >/dev/null
fi
sudo tee /etc/systemd/system/ws-audio.service >/dev/null <<'UNIT'
[Unit]
Description=Virtual audio output
[Service]
User=devuser
Group=ws-audio
Environment=HOME=/home/devuser
Environment=PULSE_RUNTIME_PATH=/run/ws-audio/runtime
Environment=PULSE_STATE_PATH=/run/ws-audio/state
RuntimeDirectory=ws-audio
RuntimeDirectoryMode=0750
ExecStart=/usr/local/bin/ws-log-run /usr/bin/pulseaudio -n --daemonize=no --exit-idle-time=-1 --disallow-exit --disallow-module-loading --disable-shm=true --realtime=no --high-priority=no --use-pid-file=no --file=/etc/workbench/audio.pa
LogNamespace=workbench
Restart=on-failure
RestartSec=1
TimeoutStopSec=5
NoNewPrivileges=true
UNIT
sudo chmod 0644 /etc/workbench/audio.pa /etc/pulse/client.conf.d/99-workbench.conf /etc/systemd/system/ws-audio.service
sudo systemctl daemon-reload
sudo systemctl reset-failed ws-audio 2>/dev/null || true
sudo systemctl restart ws-audio
for i in $(seq 1 50); do
  if pactl --server=unix:/run/ws-audio/native info >/dev/null 2>&1; then break; fi
  sleep .1
done
pactl --server=unix:/run/ws-audio/native info >/dev/null
