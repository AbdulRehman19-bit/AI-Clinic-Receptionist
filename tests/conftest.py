"""Every test file gets a new clinic: an empty database and stand-in speech and AI services. No keys, no internet."""

from collections.abc import AsyncIterator

import pytest_asyncio

import tests.environment  # noqa: F401  Must come before anything from `server`.
from tests.stand_ins import Clinic, open_clinic


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def clinic() -> AsyncIterator[Clinic]:
    """The whole app on its own port."""
    async with open_clinic() as c:
        yield c
