#!/bin/sh
# Launch in the existing graphical user manager, not the SSH environment.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec systemd-run --user --quiet --pipe --wait --collect /usr/bin/python3 -u "$here/../libexec/luminatus-caption-display-v1.py"
