"""Compare numeric and date-style versions used by uni-dl and its dependencies."""


def _version_tuple(ver: str) -> tuple[int, ...]:
    parts: list[int] = []
    for token in ver.strip().lstrip("vV").replace("-", ".").split("."):
        digits = "".join(ch for ch in token if ch.isdigit())
        if not digits:
            break
        parts.append(int(digits))
    return tuple(parts)


def is_newer_version(current: str, latest: str) -> bool:
    if not latest:
        return False
    if not current:
        return True
    cur_t = _version_tuple(current)
    lat_t = _version_tuple(latest)
    if cur_t and lat_t:
        return lat_t > cur_t
    return latest.strip() != current.strip()
