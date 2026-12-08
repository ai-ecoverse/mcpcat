#!/bin/sh
trap '' TERM HUP
"$@"
exec sleep 30
