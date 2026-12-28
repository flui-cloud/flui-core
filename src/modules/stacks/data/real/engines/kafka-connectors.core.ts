import { KAFKA_UNPACK } from './kafka-unpack.core';

/** What tells a topic in which a Kafka Connect keeps its connectors. */
export const KAFKA_CONNECTORS = String.raw`def beginning(source, key, at):
    got = fetched(source, [Reading(key, at, 0, ())], 0).get(key)
    return got[0] if got else b''


MOST_LOOKED = 16 * MIB
LOOKING_SECONDS, ALL_LOOKING_SECONDS = 5, 60


${KAFKA_UNPACK}

SETTINGS = b'{"properties":'


def in_time(until):
    if time.monotonic() >= until:
        raise Aside('TIME')


def has_connector(data, until):
    """What Kafka Connect calls one, and its settings not far behind."""
    at = data.find(SETTINGS)
    if at < 0:
        return False
    while at >= 0:
        near = data[max(at - 310, 0):max(at - 1, 0)]
        if b'connector-' in near or b'task-' in near:
            return True
        at = data.find(SETTINGS, at + 1)
        if at >= 0:
            in_time(until)
    # A name may be longer than that, so each key is read from where it begins.
    try:
        at = 0
        while at < len(data):
            in_time(until)
            size, at = number(data, at)
            end = at + size
            _, key = number(data, at + 1)
            _, key = number(data, key)
            long, key = number(data, key)
            if not at < key + max(long, 0) <= end <= len(data):
                raise ValueError
            if data.startswith((b'connector-', b'task-'), key) and data.find(SETTINGS, key + long, min(key + long + 310, end)) >= 0:
                return True
            at = end
    except (IndexError, ValueError):
        raise Aside('PACKED')
    return False


def without_connectors(source, key, at, end, seconds, spent):
    """
    Not one where a Kafka Connect keeps what it runs, with the passwords it signs
    in with, nor one that could not be looked at to its end. How long it took is
    added to what was spent, but for the waiting.
    """
    left = MOST_LOOKED
    while at < end:
        records, before = beginning(source, key, at), at
        began = time.monotonic()
        until = began + seconds - sum(spent)
        try:
            for base, batch in batches(records):
                kind, delta, *_ = HEAD.unpack_from(batch, 21)
                at = base + delta + 1
                inside = unpacked(kind & CODEC, batch[61:], left + 1, until)
                if inside is None:
                    raise Aside('PACKED')
                left -= len(inside)
                if left < 0:
                    raise Aside('UNSEEN')
                if has_connector(inside, until):
                    raise Aside('CONNECT')
                if at < end:
                    in_time(until)
        finally:
            spent.append(time.monotonic() - began)
        if at > before:
            continue
        if records:
            raise Aside('UNSEEN')
        # What was there may be gone by now. If not, nothing is left right before the end.
        at = source.offsets({key[0]: [key[1]]}, -2)[key]
        if at <= before:
            break


def connectors(source, topics, first, end):
    """
    Which of these are left out for what may be in them, and why. The short ones go
    first, each with its share of the time. One that needed more has another turn
    with what is left of it, so none is left out for the time while there is some.
    """
    found, looking = {}, ALL_LOOKING_SECONDS
    keys = sorted(((t, p[0]) for t, p in topics.items()), key=lambda k: end[k] - first[k])
    for again in (False, True):
        todo, keys = keys, []
        for n, key in enumerate(todo):
            if again and looking <= 0:
                break
            seconds = min(LOOKING_SECONDS, looking if again else max(looking / (len(todo) - n), 0.1))
            spent = []
            try:
                without_connectors(source, key, first[key], end[key], seconds, spent)
                found.pop(key[0], None)
            except Aside as why:
                found[key[0]] = str(why)
                if found[key[0]] == 'TIME' and seconds < LOOKING_SECONDS:
                    keys.append(key)
            looking -= sum(spent)
    return {t: 'UNSEEN' if why == 'TIME' else why for t, why in found.items()}`;
