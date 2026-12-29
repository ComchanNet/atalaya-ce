# Running an edge on a Raspberry Pi

An edge is a small program that sits next to your MeshCore companion radios and connects them to
your Atalaya server. A Raspberry Pi is a good home for it: it runs all day on a few watts, and one Pi
can serve several radios.

## What you need

- A Raspberry Pi 3 B+, 4, 5 or Zero 2 W, with a reliable power supply. Under-voltage causes USB
  resets that look like radio faults.
- **64-bit** Raspberry Pi OS Lite (Bookworm or later). The edge image is built for `arm64` and
  `amd64` only, so the 32-bit OS will not run it.
- A MeshCore companion radio on USB (firmware v1.11.0 or later, USB serial build), or one with
  Wi-Fi firmware reachable over TCP.
- Outbound HTTPS from the Pi to your Atalaya server. Nothing needs to reach the Pi from outside.
- An edge key from Atalaya (step 3).

## 1. Prepare the Pi

Flash 64-bit Raspberry Pi OS Lite with Raspberry Pi Imager, enabling SSH and setting a user. Then,
on the Pi:

```bash
sudo apt update && sudo apt full-upgrade -y
timedatectl status
```

`System clock synchronized: yes` must appear. A Pi has no battery-backed clock, and TLS fails if
the time is wrong.

## 2. Install Docker

Follow Docker's [instructions for Debian](https://docs.docker.com/engine/install/debian/), which
also cover Raspberry Pi OS 64-bit. Then let your user run it, and log out and back in:

```bash
sudo usermod -aG docker "$USER"
```

Limit log size, which spares the SD card. Write `/etc/docker/daemon.json`:

```json
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" } }
```

Then restart Docker:

```bash
sudo systemctl restart docker
```

## 3. Create the edge in Atalaya

In Atalaya, open **Connected radios** in the account menu. Under **Add an edge**, enter a name for where the edge lives (for
example "Hilltop Pi") and press **Create edge**. The key is shown **once**. Copy it straight into
a file on the Pi that only root can read:

```bash
sudo install -d -m 700 /etc/atalaya
sudo install -m 600 /dev/null /etc/atalaya/edge.env
sudo nano /etc/atalaya/edge.env
```

```ini
ATALAYA_API_KEY=atl_edge_…
ATALAYA_URL=https://atalaya.example.org
# Optional: the only TCP radios this edge may open (hosts, IPs or IPv4 ranges).
# ATALAYA_ALLOWED_TCP_HOSTS=192.168.1.0/24
# Optional: the only MQTT brokers observers on this edge may publish to.
# ATALAYA_ALLOWED_MQTT_HOSTS=mqtt.example.org
# Optional: seconds a radio may stay down before the health check fails (0: never).
# ATALAYA_HEALTH_RADIO_GRACE=600
```

Keeping the key in a file means you can upgrade the edge later without a new key.

## 4. Find your radio

Plug the radio in, then list it by its stable name:

```bash
ls -l /dev/serial/by-id/
```

You will see something like `usb-RAKwireless_WisCore_RAK4631_Board_…-if00 -> ../../ttyACM0`. When
you add the radio in Atalaya, use the `/dev/serial/by-id/…` path: unlike `ttyACM0`, it stays the
same across reboots and other USB devices.

## 5. Start the edge

```bash
docker run -d --name atalaya-edge --restart unless-stopped \
  -v /dev:/dev --device-cgroup-rule='c 166:* rmw' --device-cgroup-rule='c 188:* rmw' \
  --group-add dialout \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --env-file /etc/atalaya/edge.env \
  ghcr.io/comchannet/atalaya-edge:latest
```

`latest` is the newest build. To pin a version, use its tag instead, such as `26.12.13`: see
[image tags](operations.md#verifying-images).

What the options do:

- `-v /dev:/dev` with the two `--device-cgroup-rule` lines lets the edge open USB serial
  devices (`ttyACM*` is 166, `ttyUSB*` is 188) and nothing else, including radios plugged in
  later. Installing firmware on an nRF52 board needs this too: it is another USB device meanwhile.
- `--group-add dialout` gives it permission to use those devices.
- `--read-only`, `--cap-drop ALL` and `no-new-privileges` keep the container minimal. The edge
  writes only to `/tmp`.

To install firmware on a radio, the edge downloads the file from the Atalaya server, over HTTPS and with
its key. It never contacts GitHub.

The edge needs no volume: each time it connects, the server sends it the radios to use. Results it
cannot deliver while the server is out of reach wait in memory until it is back. To keep them
through a restart or upgrade of the edge as well, add `-v atalaya-edge:/data`. The volume then
holds only those results (and what simulated radios remember), never passwords or radio details.

Check it connected:

```bash
docker logs atalaya-edge
docker inspect --format '{{.State.Health.Status}}' atalaya-edge
```

The log shows `connected to server`, the health status becomes `healthy`, and the edge shows
**Online** in Atalaya.

## 6. Add the radio

On the edge's page in Atalaya, under **Add a radio**, choose USB and paste the
`/dev/serial/by-id/…` path, or enter the host and port for TCP. The edge tests the radio and shows
its name and public key. Check them and press **Confirm radio**. Then add repeaters from
**Equipment**.

Every 30 seconds the edge checks its radios. A radio that has sent nothing for 30 seconds is asked
for its battery level; if it does not answer within 10 seconds, the edge drops the link and
reconnects. A socket can stay open with nothing serving it, for example when a Wi-Fi companion
takes another client. To see each radio's state and when it last sent anything:

```bash
docker exec atalaya-edge node -e "fetch('http://127.0.0.1:9721/healthz').then(r=>r.text()).then(console.log)"
```

If a radio stays down for 10 minutes, the health status becomes `unhealthy`. Docker Swarm then
restarts the edge, which plain Docker does not. Set `ATALAYA_HEALTH_RADIO_GRACE` to change the 10
minutes (in seconds), or to `0` to keep radios out of the health status.

## Upgrading

```bash
docker pull ghcr.io/comchannet/atalaya-edge:latest
docker rm -f atalaya-edge
```

Then run the command from step 5 again. The data volume and the key file carry over. The edge
reconnects, and any results waiting in its outbox are delivered.

## Rotating or revoking the key

- **Rotate key** on the edge's page gives a new key and disconnects the old one at once. Put the new key
  in `/etc/atalaya/edge.env`, then re-create the container as in [Upgrading](#upgrading).
- **Revoke** disconnects the edge for good. Use it when a Pi is lost or retired.

## Troubleshooting

| Symptom                                                | Cause and fix                                                                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Log: `the server rejected the API key`                 | The key was rotated or revoked, or mistyped. Put the current key in `edge.env` and re-create the container.                |
| Log: `ATALAYA_URL must use https`                      | Use the `https://` address. Plain HTTP is only for local development.                                                      |
| Log: `another edge connected with this key`            | Two edges share one key. Each Pi needs its own edge and key.                                                               |
| Log: `the server no longer supports this edge version` | Upgrade the edge.                                                                                                          |
| Radio test fails at `open`                             | Wrong path, or the radio is in use by something else. Check `ls -l /dev/serial/by-id/` and close any serial console.       |
| Radio test fails at `self_info`                        | The radio is not running companion USB firmware, or needs a reset.                                                         |
| Radio disconnects now and then                         | Usually power. `vcgencmd get_throttled` should print `throttled=0x0`. Use the official power supply, or a powered USB hub. |
| Edge offline after a power cut                         | Check the clock (step 1), then `docker logs atalaya-edge`.                                                                 |
