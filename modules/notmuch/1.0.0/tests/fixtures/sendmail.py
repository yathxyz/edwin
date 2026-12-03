# SPDX-License-Identifier: GPL-3.0-or-later
"""A sendmail sink for the private integration fixture; never delivers mail."""
import os
import shutil
import signal
import sys

with open(sys.argv[1], "xb") as output:
    shutil.copyfileobj(sys.stdin.buffer, output)

if sys.argv[2:] == ["--terminate"]:
    # The message has reached the sink, but sendmail cannot acknowledge it.
    os.kill(os.getpid(), signal.SIGTERM)
