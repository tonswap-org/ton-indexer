"""The example site configuration, loaded into the modules under test."""
import json
from pathlib import Path

SITE = json.loads((Path(__file__).parent / 'site.example.json').read_bytes())


def configure(*modules):
    for module in modules:
        module.configure(SITE)
