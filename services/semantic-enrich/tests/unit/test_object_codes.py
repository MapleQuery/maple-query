from __future__ import annotations

import pytest

from semantic_enrich.core import object_codes
from semantic_enrich.core.object_codes_data import CODES, REPORT_OBJECTS


def test_professional_services_is_all_of_standard_object_04() -> None:
    cat = object_codes.resolve("professional_services")
    assert cat.level == "standard_object"
    assert set(cat.codes) == {c for c, (_, _, so) in CODES.items() if so == "04"}
    # Published membership, including the 08xx business-service codes.
    assert {"0401", "0410", "0420", "0473", "0491", "0499", "0811", "0812", "0813", "0859", "0881"} <= set(
        cat.codes
    )
    assert not {"1250", "0230", "0584", "1340"} & set(cat.codes)


def test_report_objects_and_codes_resolve() -> None:
    assert object_codes.resolve("management_consulting").codes == ("0491",)
    assert set(object_codes.resolve("Informatics services").codes) == {"0473", "0474", "0475", "0812"}
    assert object_codes.resolve("0473").label.startswith("Information technology")
    assert object_codes.resolve("land_buildings_works").codes[0].startswith("13")
    assert object_codes.resolve("machinery_equipment").codes[0].startswith("12")


@pytest.mark.parametrize("bad", ["consulting", "473", "9999", ""])
def test_unknown_categories_list_the_valid_ones(bad: str) -> None:
    with pytest.raises(object_codes.CategoryError) as exc:
        object_codes.resolve(bad)
    assert bad == "9999" or "professional_services" in str(exc.value)


def test_normalise_code() -> None:
    assert object_codes.normalise_code(" 473 ") == "0473"
    assert object_codes.normalise_code("0473") == "0473"
    assert object_codes.normalise_code("N/A") is None and object_codes.normalise_code("#") is None


def test_generated_table_is_consistent() -> None:
    for code, (name, report, so) in CODES.items():
        assert len(code) == 4 and name and report in REPORT_OBJECTS
        assert REPORT_OBJECTS[report][1] == so
    # Every category id is unique and never a reallocation bucket.
    ids = list(object_codes.STANDARD_OBJECTS) + list(object_codes.REPORT_CATEGORIES)
    assert len(ids) == len(set(ids))
    assert not any("reallocation" in i for i in ids)
