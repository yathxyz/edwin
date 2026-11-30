# SPDX-License-Identifier: GPL-3.0-or-later
"""A sendmail sink for the private integration fixture; never delivers mail."""
import shutil
import sys

with open(sys.argv[1], "xb") as output:
    shutil.copyfileobj(sys.stdin.buffer, output)
