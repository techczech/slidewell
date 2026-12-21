#!/bin/sh
# Stand in for a Core A subprocess. The extract command's fourth argument is its input.
if [ "$4" = "failed.pptx" ]; then exit 1; fi
exit 0
