#!/usr/bin/env python3
"""Check Inky against the real firmware publisher's GitHub export, without S3."""
import argparse
import asyncio
import hashlib
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from app import crossink_assets as assets


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--assets-root', required=True, type=Path)
    parser.add_argument('--bundle-output', type=Path)
    args = parser.parse_args()
    requests = []

    async def fetch(path, limit):
        assets.validate_repository_path(path)
        requests.append(path)
        data = (args.assets_root / path).read_bytes()
        assert 0 < len(data) <= limit, path
        return data

    assert assets.REPOSITORY_ROOT == 'https://raw.githubusercontent.com/uxjulia/crossink-assets/main/assets/'
    with patch.object(assets, 'fetch_repository', fetch):
        for channel in ('stable', 'rc'):
            for kind in ('translation', 'hyphenation'):
                response = await assets.get_catalog(kind, channel)
                catalog, digest = response['catalog'], response['digest']
                assert len(catalog['entries']) == (27 if kind == 'translation' else 9)
                for entry in catalog['entries']:
                    result = await assets.download_asset(kind, channel, catalog['revision'], digest, entry['code'])
                    if kind == 'translation':
                        assert result.filename == entry['code'] + '.yaml'
                        assert hashlib.sha256(result.data).hexdigest() == entry['sha256']
                    elif args.bundle_output:
                        path = args.bundle_output / channel / (entry['code'] + '.json')
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(result.data)
                print(f'PASS {channel}: {len(catalog["entries"])} individual {kind} downloads and required companions')
    assert not any('/editor/' in path for path in requests), 'Downloading must not require editor templates'
    print('PASS GitHub-only source, no template selection or template fetch; all payloads verified')


if __name__ == '__main__':
    asyncio.run(main())
