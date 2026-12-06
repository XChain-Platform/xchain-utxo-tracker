#!/usr/bin/env bash
#*********************************************************************
#
# Copyright © 2025-2026 Dankest, LLC
# Based on XChain Platform by Dankest, LLC - https://dankest.llc
#
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# This file is part of XChain Platform. Licensed under the GNU Affero
# General Public License v3.0 or later; see LICENSE.md. A commercial
# license (without AGPL source-disclosure terms) is available -
# contact legal@dankest.llc.
#
#*********************************************************************

#
# convert-bootstrap-to-classiclevel.sh
#
# Refuse legacy RocksDB bootstraps. They contain layout-1 keys with truncated
# transaction IDs, while current trackers require layout 2 with full IDs. A
# storage-engine copy cannot recover the missing key bytes.

set -euo pipefail

cat >&2 <<'EOF'
FATAL: legacy RocksDB bootstraps contain layout 1 keys and cannot be converted
to the layout 2 store required by current trackers. Layout 1 transaction keys
do not contain the full transaction IDs needed to construct layout 2 keys.

Rebuild into a fresh empty store with bulk sync as documented in
src/bulk_sync/SPEC.md, or reset the tracker store for a full rescan. Then create
a new bootstrap from the rebuilt store. See the README Upgrading section.
EOF
exit 1
