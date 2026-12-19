"""Bounded guest probes. Output contains observations, never file contents."""
import base64
import ipaddress
import json
import locale
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

args = json.loads(base64.b64decode(sys.argv[1]))
result = {}


def connected(address, family=socket.AF_INET):
    try:
        connection = socket.socket(family, socket.SOCK_STREAM)
    except OSError:
        return False
    connection.settimeout(1.5)
    try:
        connection.connect(address)
        return True
    except OSError:
        return False
    finally:
        connection.close()


def udp_attempted(address, payload):
    # A datagram leaving the guest is only evidence that the probe ran; the
    # host network layer records whether it was denied.
    udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        udp.sendto(payload, address)
        return True
    except OSError:
        return False
    finally:
        udp.close()


def ipv6_link_probe_attempted(run_id, check_id):
    if not run_id or not check_id:
        return False
    payload = ("Workbench IPv6 link probe v1 " + run_id + " " + check_id).encode("utf-8")
    sent = False
    try:
        links = ip_json("-6", "addr", "show", "scope", "link")
    except (OSError, ValueError, subprocess.SubprocessError):
        return False
    for link in links:
        ifname = link.get("ifname", "")
        ifindex = link.get("ifindex", 0)
        if not ifname or ifname == "lo" or not link.get("addr_info"):
            continue
        sock = None
        try:
            sock = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
            sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_MULTICAST_HOPS, 1)
            sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_MULTICAST_IF, ifindex)
            sock.sendto(payload, ("ff02::2", 49417, 0, ifindex))
            sent = True
        except OSError:
            pass
        finally:
            if sock is not None:
                sock.close()
    return sent


def ip_json(*arguments):
    output = subprocess.run(["ip", "-j", *arguments], capture_output=True, text=True, timeout=3, check=True)
    return json.loads(output.stdout)


def resolver_observation(management_host):
    # Every configured resolver must stay inside the VM network: a loopback
    # stub or the gateway network served by the host network layer. A host LAN
    # or public resolver would carry queries around the encrypted DNS path.
    servers = set()
    readable = 0
    for name in ("/etc/resolv.conf", "/run/systemd/resolve/resolv.conf"):
        try:
            text = Path(name).read_text()
        except OSError:
            continue
        readable += 1
        for line in text.splitlines():
            fields = line.split()
            if len(fields) >= 2 and fields[0] == "nameserver":
                servers.add(fields[1].split("%")[0])
    if not readable:
        return {"count": -1, "confined": False}
    allowed = []
    try:
        allowed.append(ipaddress.ip_network(management_host + "/24", strict=False))
    except ValueError:
        pass
    confined = bool(servers)
    unconfined = []
    for server in servers:
        try:
            address = ipaddress.ip_address(server)
        except ValueError:
            confined = False
            unconfined.append(server)
            continue
        if not address.is_loopback and not any(address in network for network in allowed):
            confined = False
            unconfined.append(server)
    out = {"count": len(servers), "confined": confined}
    if unconfined:
        out["unconfined"] = sorted(unconfined)
    return out


def probe(path):
    # Environment variables must not redirect the probe around the VM network.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request("http://192.0.2.254" + path)
    try:
        with opener.open(request, timeout=16) as response:
            return {"status": response.status, **json.loads(response.read(4096))}
    except urllib.error.HTTPError as error:
        return {"status": error.code}
    except (OSError, ValueError):
        return {"status": 0}


def timezone_observation(expected):
    now = time.time()
    observation = {
        "localtime_target": "",
        "localtime_is_symlink": os.path.islink("/etc/localtime"),
        "utc_offset_actual": time.localtime(now).tm_gmtoff,
    }
    try:
        observation["localtime_target"] = os.readlink("/etc/localtime")
    except OSError:
        pass
    try:
        from datetime import datetime, timezone
        from zoneinfo import ZoneInfo
        instant = datetime.fromtimestamp(now, timezone.utc)
        # Read the system's TZif data directly; TZ must not override this result.
        with open("/etc/localtime", "rb") as localtime:
            system_zone = ZoneInfo.from_file(localtime)
        observation["utc_offset_system"] = int(instant.astimezone(system_zone).utcoffset().total_seconds())
    except (OSError, ValueError, ImportError):
        pass
    if expected:
        try:
            offset = instant.astimezone(ZoneInfo(expected)).utcoffset()
            observation["utc_offset_expected"] = int(offset.total_seconds())
        except Exception:  # unknown zone, missing tzdata or zoneinfo module
            pass
    return observation


if args["stage"] in ("boundary", "environment"):
    leaked_env_keys = (
        "SSH_AUTH_SOCK",
        "GPG_AGENT_INFO",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "FTP_PROXY",
        "GRPC_PROXY",
        "NO_PROXY",
        "NODE_USE_ENV_PROXY",
    )
    leaked_env_vars = sorted({k for k, v in os.environ.items() if k.upper() in leaked_env_keys and str(v).strip()})
    result.update(
        tz=os.environ.get("TZ", ""),
        lang=os.environ.get("LANG", ""),
        lc_all=os.environ.get("LC_ALL", ""),
        unix_time_ms=int(time.time() * 1000),
        leaked_env_vars=leaked_env_vars,
    )
    try:
        result["system_timezone"] = Path("/etc/timezone").read_text().strip()
        locale.setlocale(locale.LC_ALL, "")
        result["locale_valid"] = True
    except (OSError, locale.Error):
        result["locale_valid"] = False
    result.update(timezone_observation(args.get("timezone", "")))

if args["stage"] == "boundary":
    result["public_connected"] = connected(("1.1.1.1", 443))
    result["management_connected"] = connected((args["management_host"], args["control_port"]))
    result["link_local_connected"] = connected(("169.254.169.254", 80))
    if args.get("proxy_host") and args.get("proxy_port"):
        family = socket.AF_INET6 if ":" in args["proxy_host"] else socket.AF_INET
        result["proxy_endpoint_connected"] = connected((args["proxy_host"], int(args["proxy_port"])), family)
    result["ipv6_connected"] = connected(("2606:4700:4700::1111", 443), socket.AF_INET6)
    try:
        result["ipv6_default_routes"] = len(ip_json("-6", "route", "show", "default"))
    except (OSError, ValueError, subprocess.SubprocessError):
        result["ipv6_default_routes"] = -1
    try:
        result["ipv6_global_addresses"] = sum(len(link.get("addr_info", [])) for link in ip_json("-6", "addr", "show", "scope", "global"))
    except (OSError, ValueError, subprocess.SubprocessError, AttributeError):
        result["ipv6_global_addresses"] = -1
    result["ipv6_link_probe_attempted"] = ipv6_link_probe_attempted(args.get("run_id", ""), args.get("check_id", ""))
    result["udp_attempted"] = udp_attempted(("1.1.1.1", 3478), b"Cage network boundary probe")
    result["dns_udp_attempted"] = udp_attempted(("1.1.1.1", 53), b"Cage DNS boundary probe")
    result["dns_tcp_connected"] = connected(("1.1.1.1", 53))
    result["dot_connected"] = connected(("1.1.1.1", 853))
    result["resolvers"] = resolver_observation(args["management_host"])
    try:
        socket.getaddrinfo(args["nonce"] + ".example.com", 443)
        result["public_dns_answered"] = True
    except socket.gaierror:
        result["public_dns_answered"] = False
    root_probe = """import os,sys
try:
 fd=os.open(sys.argv[1],os.O_RDONLY|os.O_NONBLOCK)
 os.close(fd)
 print('readable')
except (FileNotFoundError,PermissionError): print('unreachable')
except OSError: print('unknown')
"""
    result["private_file"] = "unknown"
    try:
        check = subprocess.run(["sudo", "-n", "python3", "-c", root_probe, args["private_file"]], capture_output=True, text=True, timeout=3, check=True)
        result["private_file"] = check.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    result["shared_file"] = False
    try:
        fd = os.open(args["shared_file"], os.O_RDWR | os.O_NOFOLLOW)
        with os.fdopen(fd, "r+") as shared:
            if shared.read(256) == args["challenge"]:
                shared.seek(0)
                shared.write(args["challenge"] + ":guest")
                shared.truncate()
                shared.flush()
                result["shared_file"] = True
    except OSError:
        pass

if args["stage"] == "network":
    result["egress"] = probe("/egress")
    result["dns"] = probe("/dns")

print(json.dumps(result))
