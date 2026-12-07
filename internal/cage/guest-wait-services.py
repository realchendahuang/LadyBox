import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


def _check_tcp(host, port):
    with socket.create_connection((host, port), timeout=2):
        return


def wait(config_path='/etc/workbench/browser-control.json', endpoints=None, timeout=60, headless=False):
    if not headless:
        headless = os.environ.get('CAGE_HEADLESS_VM') == '1' or '--headless' in sys.argv[1:]
    token = json.loads(Path(config_path).read_text())['token']
    if headless:
        if not token:
            raise SystemExit('Browser control token missing in headless mode.')
        return
    endpoints = endpoints or (
        ('tcp://127.0.0.1:15900', False),
        ('http://127.0.0.1:18500/health', True),
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            for address, browser in endpoints:
                if address.startswith('tcp://'):
                    host, port = address[len('tcp://'):].rsplit(':', 1)
                    _check_tcp(host, int(port))
                    continue
                headers = {'Authorization': 'Bearer ' + token} if browser else {}
                request = urllib.request.Request(address, headers=headers)
                with opener.open(request, timeout=2) as response:
                    if browser and json.loads(response.read(1024)).get('ready') is not True:
                        raise ValueError('Browser is starting')
            return
        except (OSError, ValueError, urllib.error.URLError):
            time.sleep(0.08)
    raise SystemExit('Browser or display service did not become ready. Inspect the guest service logs and retry.')


if __name__ == '__main__':
    wait()
