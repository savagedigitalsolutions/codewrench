# Agent computers

Each agent can have its own desktop computer: a container running a 1280x800 desktop, Chromium with a persistent profile, and LibreOffice. The image and its control service live in `infra/agent-computer/`. The server starts and stops these containers with rootless podman, running as the same user as the server.

The design rests on two constraints, and every step below exists to keep them true.

1. **Nothing listens on the network.** Other people with accounts on the same machine can connect to any local TCP port, `127.0.0.1` included. VNC, the browser's DevTools and the action API all go through one unix socket per computer, `~/.codewrench/computers/<id>/run/computerd.sock`. Its folder is mode 0700. Containers get outbound network only (`--network=pasta`) and publish no ports.
2. **No root at runtime.** The server does not use Docker: membership in the docker group amounts to root, and Docker's data is readable by others in that group. It does not use a root helper either. Rootless podman maps the container's user to the server's own user (`--userns=keep-id`), so an agent's files on the host belong to that user, in folders only that user can open.

## One-time setup (root)

The host owner runs these once as root. The examples assume the server runs as user `agents` and the pool is `tank`.

```sh
sudo apt install -y podman passt uidmap

# All agent computers together; raise later with: sudo zfs set quota=500G tank/codewrench-computers
sudo zfs create -o mountpoint=/var/lib/codewrench-computers -o quota=300G -o compression=lz4 tank/codewrench-computers
sudo chown agents:agents /var/lib/codewrench-computers
sudo chmod 700 /var/lib/codewrench-computers
```

Then, still as root, create one dataset for each agent that gets a computer, with a 30 GB cap. `<computerId>` is the agent id with anything other than letters, digits, `_`, `.` and `-` turned into `-`, and any leading characters that are not letters or digits dropped:

```sh
sudo zfs create -o quota=30G tank/codewrench-computers/<computerId>
sudo chown agents:agents /var/lib/codewrench-computers/<computerId>
sudo chmod 700 /var/lib/codewrench-computers/<computerId>
```

Next, as the server user (no root), check that podman runs rootless and point the server at the storage. The server reads `T3CODE_COMPUTERS_STORAGE_ROOT`, and without it uses `computer-storage` under its base dir. Do both, so the path holds even if the environment line is lost:

```sh
podman info --format '{{.Host.Security.Rootless}}'   # prints true

# With --base-dir ~/.codewrench, the default path is ~/.codewrench/computer-storage
ln -s /var/lib/codewrench-computers ~/.codewrench/computer-storage
```

Then add this line to the `[Service]` section of the server's unit, and run `systemctl --user daemon-reload` before restarting it. A restart alone keeps the old environment:

```ini
Environment=T3CODE_COMPUTERS_STORAGE_ROOT=/var/lib/codewrench-computers
```

If the path is missing, Agents > Computers shows "Setup needed on the server" with the exact path the server wants.

**Why the datasets are not mounted under `/mnt/agents-storage`.** On the host server, `/mnt/agents-storage` is an fstab bind mount of `/tank/home/developer-storage`, set to mount after `zfs-mount.service`. A dataset mounted inside it would be covered by the bind at the next boot. A dataset at `/var/lib/codewrench-computers` mounts with the rest of the pool.

**Why each agent's dataset needs root.** On Linux, `zfs allow` can delegate `create` but not `mount` to a non-root user, so every new dataset is a root step. An agent without a dataset of its own still works: its home is a plain folder under the parent dataset and shares the parent's quota. Its computer card then shows "Shared storage".

**Ownership.** The server refuses to start a computer unless the storage root and each agent's folder belong to the server user with mode 0700. It follows the symlink for the storage root, so the check applies to the dataset itself.

## Building the image

```sh
bash infra/agent-computer/build-image.sh
```

This tags `localhost/codewrench-agent-computer:<commit>` and `:latest` in the server user's podman storage. The commit is the last one that touched `infra/agent-computer/`. Rebuild after changing anything in that folder. A running computer keeps its image until it is stopped.

To check only that the image builds, on a machine without podman, use `CONTAINER_ENGINE=docker`. Delete that image afterwards, and never run a real agent computer on Docker.

## How a computer runs

The server starts each computer roughly like this. `<storageRoot>` is the path from setup; home is the agent's dataset; `run` is the socket folder:

```sh
podman run -d --name codewrench-computer-<computerId> --init \
  --read-only --tmpfs /tmp:rw,size=1g,mode=1777 --shm-size=1g \
  --cap-drop=all --security-opt=no-new-privileges \
  --cpus=2 --memory=4g --pids-limit=1024 \
  --label codewrench.computer.pids-limit=1024 \
  --network=pasta --userns=keep-id:uid=1000,gid=1000 --tz=local \
  -v <storageRoot>/<computerId>/home:/home/agent \
  -v ~/.codewrench/computers/<computerId>/run:/run/computer \
  localhost/codewrench-agent-computer:latest
```

- When launched from a Linux systemd service (including inherited `INVOCATION_ID`), `podman run` and `podman start` run inside a separate user scope. This requires `systemd-run` and a running user manager. Podman moves containers out of the server service, but its pasta network helper otherwise stays behind and is killed when the server stops, leaving Chromium running offline. The scope keeps networking alive with the container; launches outside that service context remain direct. Existing running containers need a normal stop/start after upgrading to adopt this isolation.
- The pids limit is 1024 for an agent's own computer and 4096 for the shared browser (`codewrench-computer-shared-browser`), which holds every thread's tabs. Each tab is a renderer process with some 40 threads: on 2026-11-11 the shared browser reached 972 of 1024 with 22 tabs, Chromium logged `pthread_create: Resource temporarily unavailable` and `Zygote could not fork`, and every `preview_*` call timed out after 15 s until the limit was raised by hand. The limit a container was created with is in its `codewrench.computer.pids-limit` label (no label means 1024). A stopped container on another limit is replaced at the next start; a running one is raised once with `podman update --pids-limit`, which podman forgets when the container restarts. To check: `podman exec codewrench-computer-shared-browser cat /sys/fs/cgroup/pids.current /sys/fs/cgroup/pids.max`.
- Tabs in the shared browser are kept from piling up: a thread keeps at most 4 (opening another closes the one it used longest ago), a thread's tab unused for 2 hours is closed, and a tab no thread owns (left by an earlier server process, whose tab ownership is only in memory, or opened by hand in the live view) is closed 2 hours after the server first sees it. Never closed: a tab of a thread with a waiting sign-in card, an unowned tab that shows a sign-in page, any unowned tab while the owner holds control in the live view (the 2 hours start again), and the last tab. Sign-ins are in the profile, so closing a tab signs nobody out.
- There are two browsers, with separate sign-ins. The `preview_*` tools open web addresses in the shared browser while it is on; the `computer` tool and `vault_fill` always drive the thread's own computer. While the shared browser is on, every sign-in card opens the shared browser, including one raised with `computer: true`, so an owner's sign-in through a card never reaches the thread's own computer.
- At most 6 computers run at once.
- A computer stops after 30 minutes without use. Its home and the Chromium profile in it persist, so sign-ins survive restarts.
- The server removes its own containers that have been stuck in `Stopping` for 10 minutes, or stopped and unused for an hour (checked two minutes after start, then every 20 minutes). The next start recreates the container on the same home, so no manual `podman rm` is needed.
- Chromium runs with `--no-sandbox`. Its own sandbox needs namespace or setuid powers that the container has dropped, so the container is the sandbox.
- Saved passwords and autofill are turned off by managed policy. Passwords come only from the vault, filled by the server.

## Checks

Run these after setup and after any change to the run flags:

```sh
# No TCP listener belongs to a container or computerd (expect no output):
ss -Hltnp | grep -E 'conmon|pasta|Xvnc|computerd|chromium'

# As root: another local user cannot reach the sockets (expect "Permission denied"):
sudo -u james ls ~agents/.codewrench/computers

# A computer answers on its socket:
curl --unix-socket ~/.codewrench/computers/<computerId>/run/computerd.sock http://computer/health
```
