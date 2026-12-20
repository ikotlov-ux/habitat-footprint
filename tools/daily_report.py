#!/usr/bin/env python3
"""Telegram-отчёты по полевым данным IPEE/Habitat32 на Яндекс Диске.

Запуск (переменные окружения TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
YANDEX_DISK_TOKEN):
    python tools/daily_report.py digest
    python tools/daily_report.py poll
    python tools/daily_report.py webhook info|set|delete

Режим poll также принимает событие webhook из HF_CLIENT_PAYLOAD (см. webhook_command).

Используются только модули стандартной библиотеки Python.
"""

import argparse
import csv
import datetime as dt
import hashlib
import html
import io
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field


MOSCOW_TZ = dt.timezone(dt.timedelta(hours=3), name="Moscow")
DISK_ROOT = "disk:/IPEE/Habitat32"
BOT_USERNAME = "habitat_footprint_bot"
RETRY_DELAYS = (5, 15, 45)  # Три повтора после первоначального запроса.
REQUEST_TIMEOUT = 30

# Кеш подсчитанной статистики между запусками опроса (файл вне Git).
CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cache")
CACHE_PATH = os.path.join(CACHE_DIR, "dataset-cache.json")
CACHE_VERSION = 1
CACHE_TTL_MINUTES = 30          # Свежее значение — команды не читают Яндекс Диск.
CACHE_MAX_AGE_MINUTES = 180     # Старше — не используем даже при недоступном Диске.
DAY_STATS_FIELDS = (
    "points", "snow", "photos_arrived", "photos_taken", "tracks",
    "files", "point_csvs", "gpx_files",
)

FUN_LINES = (
    "Снег скрипит — значит, день идёт по плану!",
    "Точка записана — день уже не зря. Всё остальное — бонус.",
    "Кабан прошёл здесь раньше вас. Уважайте старших!",
    "Рысь может прыгнуть до 4 метров. А вы сегодня сколько прошли?",
    "Под снегом примерно 0 °C — зимняя тайна для тех, кто меряет плотность.",
    "GPS-трек — автопортрет вашего дня. Красивый!",
    "Фото с линейкой — это наука с характером.",
    "Термос с чаем — самый точный прибор в поле.",
    "Следы на снегу хранят истории. Спасибо, что записываете их для науки!",
    "Чем глубже снег, тем интереснее его плотность.",
    "Снежная корка блестит, а таблица точек становится всё внушительнее! ✨",
    "GPS иногда гуляет сам по себе, но хороший трек всегда находит дорогу домой.",
    "Лось оставил автограф на снегу. Без росчерка в CSV не обошлось! 🫎",
    "Полевой дневник пополнился: ещё один день природы теперь доступен науке!",
    "Камера видит снежинку, а учёный — целую историю зимы. 📷",
    "Мороз щиплет щёки, зато данные получаются свеженькими! ❄️",
    "Термос полон, батарейки заряжены — полевой детектив готов к работе!",
    "Соболь не сдал координаты, но следы выдали его с потрохами.",
    "Сегодняшний маршрут похож на автограф зайца: замысловато и прекрасно!",
    "У каждой снежинки свой характер, а у каждой точки — координаты.",
    "Если термос говорит «глоток», наука отвечает «ещё одна точка»!",
    "Снегомерная трубка снова доказала: глубина важна и в исследованиях.",
    "Птицы проверили маршрут с воздуха и оставили высокую оценку. 🐦",
    "Тишина в лесу обманчива: следы ведут оживлённые переговоры.",
    "GPS-приёмник поймал спутники. Поймать бы ещё горячий обед без паузы!",
    "Хороший трек похож на лабиринт, из которого выходит новая наука.",
    "Фотоаппарат щёлкнул — и зимний лес получил ещё одну страницу дневника.",
    "Тёплые варежки и точные данные — идеальная полевая пара. 🧤",
    "Заяц петляет, наблюдатель записывает: у каждого свой маршрут к успеху!",
    "Погода решила устроить снегопад — бесплатное обновление полевого пейзажа.",
    "На сугробе написано многое. Наши CSV переводят это на язык науки.",
    "Следовая дорожка — это лесной чат, а вы сегодня внимательно его прочитали.",
    "Даже облака любопытствуют, сколько точек появится в сегодняшней сводке. ☁️",
    "Плотность снега измерена, плотность впечатлений зашкаливает!",
    "Лесной дед Мороз подбросил следов, а не подарков. Нам и это радость! 🎁",
    "Маршрут завершён, термос опустел, а наука заметно пополнилась!",
)


@dataclass
class DayStats:
    points: int = 0
    snow: int = 0
    photos_arrived: int = 0
    photos_taken: int = 0
    tracks: int = 0
    files: int = 0
    point_csvs: int = 0
    gpx_files: int = 0

    def add(self, other):
        for name in (
            "points", "snow", "photos_arrived", "photos_taken", "tracks",
            "files", "point_csvs", "gpx_files",
        ):
            setattr(self, name, getattr(self, name) + getattr(other, name))
        return self

    @property
    def has_data(self):
        return any((
            self.points, self.snow, self.photos_arrived,
            self.photos_taken, self.tracks,
        ))

    @property
    def has_files(self):
        return self.files > 0


@dataclass
class Dataset:
    observers: dict = field(default_factory=dict)
    first_day: object = None


def dataset_to_json(dataset):
    """Сериализовать только подсчитанную статистику; токены и исходные файлы не входят."""
    observers = {}
    for name, days in dataset.observers.items():
        observers[name] = {
            day.isoformat(): {f: getattr(stats, f) for f in DAY_STATS_FIELDS}
            for day, stats in days.items()
        }
    return {
        "version": CACHE_VERSION,
        "updated_at": int(time.time()),
        "first_day": dataset.first_day.isoformat() if dataset.first_day else None,
        "observers": observers,
    }


def dataset_from_json(payload):
    """Восстановить Dataset; чужая версия или любой сбой формата отклоняются."""
    if not isinstance(payload, dict) or payload.get("version") != CACHE_VERSION:
        return None
    observers = payload.get("observers")
    if not isinstance(observers, dict):
        return None
    dataset = Dataset()
    try:
        if payload.get("first_day"):
            dataset.first_day = dt.date.fromisoformat(payload["first_day"])
        for name, days in observers.items():
            if not isinstance(days, dict):
                return None
            restored = {}
            for day_key, stats in days.items():
                if not isinstance(stats, dict):
                    return None
                restored[dt.date.fromisoformat(day_key)] = DayStats(
                    **{f: int(stats.get(f, 0)) for f in DAY_STATS_FIELDS}
                )
            dataset.observers[name] = restored
    except (TypeError, ValueError):
        return None
    return dataset


def cache_updated_at(path=CACHE_PATH):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return int(json.load(handle)["updated_at"])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def load_dataset_cache(path=CACHE_PATH):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return dataset_from_json(json.load(handle))
    except (OSError, ValueError):
        return None


def save_dataset_cache(dataset, path=CACHE_PATH):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(dataset_to_json(dataset), handle, ensure_ascii=False)
    os.replace(temporary, path)


def moscow_today(now=None):
    """Текущая календарная дата в Москве (UTC+3)."""
    if now is None:
        return dt.datetime.now(MOSCOW_TZ).date()
    if now.tzinfo is None:
        raise ValueError("now должен содержать часовой пояс")
    return now.astimezone(MOSCOW_TZ).date()


def parse_day_folder(name):
    """Вернуть date для гггг-мм-дд или дд-мм-гг, иначе None."""
    match = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", name)
    if match:
        try:
            return dt.date(*(int(part) for part in match.groups()))
        except ValueError:
            return None
    match = re.fullmatch(r"(\d{2})-(\d{2})-(\d{2})", name)
    if match:
        day, month, year = (int(part) for part in match.groups())
        try:
            return dt.date(2000 + year, month, day)
        except ValueError:
            return None
    return None


def display_day(day):
    return day.strftime("%d.%m.%Y")


def safe_error(exc):
    """Короткое описание ошибки без URL, значений секретов и переводов строк."""
    text = str(exc).strip() or exc.__class__.__name__
    for name in (
        "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "YANDEX_DISK_TOKEN",
        "BAIDU_ACCESS_TOKEN",
    ):
        value = os.environ.get(name)
        if value:
            text = text.replace(value, "[скрыто]")
    text = re.sub(r"https?://\S+", "[URL скрыт]", text)
    text = re.sub(r"\b\d{5,}:[A-Za-z0-9_-]{10,}\b", "[токен скрыт]", text)
    return " ".join(text.split())[:500]


def request_bytes(service, url, *, headers=None, payload=None):
    """HTTP-запрос с тремя повторами; URL никогда не попадает в ошибки."""
    last_error = "неизвестная ошибка"
    for attempt in range(len(RETRY_DELAYS) + 1):
        try:
            request = urllib.request.Request(
                url,
                data=payload,
                headers=headers or {},
                method="POST" if payload is not None else "GET",
            )
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
                return response.read()
        except urllib.error.HTTPError as exc:
            last_error = "HTTP {0}".format(exc.code)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = exc.__class__.__name__
        if attempt < len(RETRY_DELAYS):
            time.sleep(RETRY_DELAYS[attempt])
    raise RuntimeError("{0}: {1}".format(service, last_error))


def request_json(service, url, *, headers=None, payload=None):
    raw = request_bytes(service, url, headers=headers, payload=payload)
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise RuntimeError("{0}: некорректный JSON".format(service))


class YandexDisk:
    def __init__(self, token):
        self.headers = {"Authorization": "OAuth " + token}

    def list_dir(self, path):
        items = []
        limit = 200
        while True:
            query = urllib.parse.urlencode({
                "path": path,
                "limit": limit,
                "offset": len(items),
            })
            data = request_json(
                "Яндекс Диск",
                "https://cloud-api.yandex.net/v1/disk/resources?" + query,
                headers=self.headers,
            )
            embedded = data.get("_embedded", {})
            batch = embedded.get("items", [])
            if not isinstance(batch, list):
                raise RuntimeError("Яндекс Диск: неожиданный ответ листинга")
            items.extend(batch)
            total = embedded.get("total")
            if not batch or len(batch) < limit:
                break
            if isinstance(total, int) and len(items) >= total:
                break
        return items

    def download_text(self, path):
        query = urllib.parse.urlencode({"path": path})
        data = request_json(
            "Яндекс Диск",
            "https://cloud-api.yandex.net/v1/disk/resources/download?" + query,
            headers=self.headers,
        )
        href = data.get("href")
        if not isinstance(href, str) or not href:
            raise RuntimeError("Яндекс Диск: не получена ссылка скачивания")
        raw = request_bytes("Яндекс Диск (скачивание)", href)
        return raw.decode("utf-8-sig", errors="replace")


class Telegram:
    def __init__(self, token, chat_id):
        self.base_url = "https://api.telegram.org/bot" + token + "/"
        self.chat_id = chat_id

    def call(self, method, **params):
        payload = urllib.parse.urlencode(params).encode("utf-8")
        data = request_json("Telegram", self.base_url + method, payload=payload)
        if not isinstance(data, dict) or not data.get("ok"):
            code = data.get("error_code", "неизвестно") if isinstance(data, dict) else "неизвестно"
            raise RuntimeError("Telegram: ошибка API {0}".format(code))
        return data.get("result")

    def get_updates(self, offset=None):
        params = {
            "timeout": 0,
            "limit": 100,
            "allowed_updates": json.dumps(["message"]),
        }
        if offset is not None:
            params["offset"] = offset
        result = self.call("getUpdates", **params)
        if not isinstance(result, list):
            raise RuntimeError("Telegram: неожиданный ответ getUpdates")
        return result

    def acknowledge(self, offset):
        # Вызов getUpdates со следующим offset подтверждает все прошлые updates.
        self.call(
            "getUpdates", offset=offset, timeout=0, limit=1,
            allowed_updates=json.dumps(["message"]),
        )

    def send(self, text):
        for part in split_telegram_message(text):
            self.call(
                "sendMessage",
                chat_id=self.chat_id,
                text=part,
                parse_mode="HTML",
                disable_web_page_preview="true",
            )


def split_telegram_message(text, limit=4096):
    """Разбить длинную сводку по строкам, не повреждая HTML-разметку."""
    parts, current = [], ""
    for line in text.split("\n"):
        if len(line) > limit:
            raise ValueError("Telegram: одна строка сообщения превышает лимит")
        candidate = line if not current else current + "\n" + line
        if current and len(candidate) > limit:
            parts.append(current)
            current = line
        else:
            current = candidate
    if current or not parts:
        parts.append(current)
    return parts


def child_path(parent, name):
    return parent.rstrip("/") + "/" + name


def csv_rows(text):
    """Вернуть (заголовок, непустые строки данных), учитывая запятые и кавычки."""
    rows = [
        row for row in csv.reader(io.StringIO(text))
        if any(cell.strip() for cell in row)
    ]
    if not rows:
        return [], []
    header = [cell.strip().lstrip("\ufeff") for cell in rows[0]]
    return header, rows[1:]


def snow_fallback_count(header, rows):
    try:
        index = header.index("point_no")
    except ValueError:
        return len(rows)
    point_numbers = {
        row[index].strip() for row in rows
        if index < len(row) and row[index].strip()
    }
    return len(point_numbers) if point_numbers else len(rows)


def read_day(client, path, items):
    stats = DayStats()
    snow_files = []
    primary_has_snow_column = False

    for item in items:
        if item.get("type") != "file":
            continue
        name = item.get("name", "")
        lower = name.lower()
        file_path = child_path(path, name)
        if lower.endswith(".gpx"):
            stats.gpx_files += 1
            stats.files += 1
        elif lower.endswith(".csv"):
            stats.files += 1
            header, rows = csv_rows(client.download_text(file_path))
            if lower.endswith("-photos.csv"):
                stats.photos_taken += len(rows)
            elif lower.endswith("-animals.csv"):
                stats.tracks += len(rows)
            elif lower.endswith("-snow.csv"):
                snow_files.append((header, rows))
            else:
                stats.point_csvs += 1
                stats.points += len(rows)
                if "has_snow" in header:
                    primary_has_snow_column = True
                    index = header.index("has_snow")
                    true_values = {"1", "true", "yes", "y", "да"}
                    stats.snow += sum(
                        1 for row in rows
                        if index < len(row) and row[index].strip().casefold() in true_values
                    )

    if not primary_has_snow_column:
        stats.snow += sum(snow_fallback_count(header, rows) for header, rows in snow_files)

    for item in items:
        if item.get("type") == "dir" and item.get("name", "").lower() == "photos":
            photos = client.list_dir(child_path(path, item["name"]))
            stats.photos_arrived += sum(
                1 for photo in photos
                if photo.get("type") == "file"
                and photo.get("name", "").lower().endswith((".jpg", ".jpeg"))
            )
            if stats.photos_arrived:
                stats.files += 1
    return stats


def scan_dataset(client):
    dataset = Dataset()
    for observer_item in client.list_dir(DISK_ROOT):
        if observer_item.get("type") != "dir":
            continue
        observer = observer_item.get("name", "")
        if not observer:
            continue
        observer_path = child_path(DISK_ROOT, observer)
        days = {}
        for day_item in client.list_dir(observer_path):
            if day_item.get("type") != "dir":
                continue
            folder_name = day_item.get("name", "")
            day = parse_day_folder(folder_name)
            if day is None:
                continue
            if dataset.first_day is None or day < dataset.first_day:
                dataset.first_day = day
            day_path = child_path(observer_path, folder_name)
            stats = read_day(client, day_path, client.list_dir(day_path))
            if not stats.has_files:
                continue  # Пустые папки не создают ни строк, ни предупреждений.
            days.setdefault(day, DayStats()).add(stats)
        if days:
            dataset.observers[observer] = days
    return dataset


def aggregate(days, start=None, end=None):
    result = DayStats()
    for day, stats in days.items():
        if start is not None and day < start:
            continue
        if end is not None and day > end:
            continue
        result.add(stats)
    return result


def stats_line(stats, lang="ru"):
    if lang == "en":
        return "points {0} (snow: {1}), photos {2}/{3}, animal signs {4}".format(
            stats.points, stats.snow, stats.photos_arrived, stats.photos_taken, stats.tracks,
        )
    return (
        "точки {0} (снег: {1}), фото {2}/{3}, следы {4}"
        .format(stats.points, stats.snow, stats.photos_arrived, stats.photos_taken, stats.tracks)
    )


def render_section(dataset, start, end, heading, *, single_day=None, missing_for=None, lang="ru"):
    english = lang == "en"
    lines = ["<b>{0}</b>".format(heading)]
    totals = DayStats()
    observers_with_lines = 0

    for observer in sorted(dataset.observers, key=str.casefold):
        days = dataset.observers[observer]
        stats = aggregate(days, start, end)
        if stats.has_files:
            observers_with_lines += 1
            totals.add(stats)
            name = html.escape(observer)
            lines.append("{0}: {1}".format(name, stats_line(stats, lang)))
            if stats.photos_arrived < stats.photos_taken:
                warning = (
                    "⚠️ {0}: photos have not finished uploading (taken {1}, arrived {2})"
                    if english else "⚠️ {0}: фото не догрузились (снято {1}, дошло {2})"
                )
                lines.append(warning.format(name, stats.photos_taken, stats.photos_arrived))
            for day in sorted(days):
                if start is not None and day < start:
                    continue
                if end is not None and day > end:
                    continue
                day_stats = days[day]
                if day_stats.has_files and (not day_stats.point_csvs or not day_stats.gpx_files):
                    warning = (
                        "⚠️ {0} {1}: daily files missing (CSV/GPX)"
                        if english else "⚠️ {0} {1}: нет файлов дня (CSV/GPX)"
                    )
                    lines.append(warning.format(name, display_day(day)))

    if not observers_with_lines:
        if single_day is not None:
            template = "No data received for {0}" if english else "Данных за {0} не поступало"
            lines.append(template.format(display_day(single_day)))
        elif start is not None:
            lines.append("No data received for this period" if english else "Данных за этот период не поступало")
        else:
            lines.append("No data yet" if english else "Данных пока нет")
    lines.append(("<b>Total:</b> " if english else "<b>Итого:</b> ") + stats_line(totals, lang))

    if missing_for is not None:
        week_start = missing_for - dt.timedelta(days=6)
        for observer in sorted(dataset.observers, key=str.casefold):
            days = dataset.observers[observer]
            active = any(
                week_start <= day <= missing_for and stats.has_data
                for day, stats in days.items()
            )
            today_stats = days.get(missing_for, DayStats())
            if active and not today_stats.has_data:
                template = "❌ {0}: no data for the day" if english else "❌ {0}: за день нет данных"
                lines.append(template.format(html.escape(observer)))
    return "\n".join(lines)


def fun_for_date(day):
    digest = hashlib.sha256(day.isoformat().encode("ascii")).digest()
    return FUN_LINES[int.from_bytes(digest[:8], "big") % len(FUN_LINES)]


def with_fun(text, day=None):
    line = fun_for_date(day) if day is not None else random.SystemRandom().choice(FUN_LINES)
    return text.rstrip() + "\n\n" + line


def baidu_placeholder(lang="ru"):
    return "Baidu Netdisk: no data yet" if lang == "en" else "百度网盘: ещё нет данных"


def commands_text(lang="ru"):
    if lang == "en":
        return (
            "<b>Bot commands</b>\n"
            "/today — current Moscow day (UTC+3)\n"
            "/week — last 7 days, including today\n"
            "/total — all-time data\n"
            "/help — this list"
        )
    return (
        "<b>Команды бота</b>\n"
        "/today — текущий день по Москве (UTC+3)\n"
        "/week — последние 7 дней, включая сегодня\n"
        "/total — данные за всё время\n"
        "/help — этот список"
    )


def bilingual(russian, english, day=None):
    """Одинаковые данные на двух языках; список команд завершает сообщение."""
    body = with_fun(russian.rstrip(), day)
    return (
        body + "\n\n" + commands_text("ru")
        + "\n\n<b>English</b>\n" + english.rstrip() + "\n\n" + commands_text("en")
    )


def render_digest(dataset, report_day):
    week_start = report_day - dt.timedelta(days=6)
    total_heading = "Всего"
    total_heading_en = "All time"
    if dataset.first_day is not None:
        suffix = " (с {0})".format(display_day(dataset.first_day))
        total_heading += suffix
        total_heading_en += " (since {0})".format(display_day(dataset.first_day))
    sections = [
        "<b>Habitat/Footprint — полевая сводка</b>\nОтчётный день по Москве (UTC+3): {0}".format(display_day(report_day)),
        render_section(
            dataset, report_day, report_day, "День: {0}".format(display_day(report_day)),
            single_day=report_day, missing_for=report_day,
        ),
        render_section(
            dataset, week_start, report_day,
            "7 дней: {0}–{1}".format(display_day(week_start), display_day(report_day)),
        ),
        render_section(dataset, None, None, total_heading),
        baidu_placeholder(),
    ]
    sections_en = [
        "<b>Habitat/Footprint — field digest</b>\nReport day (Moscow, UTC+3): {0}".format(display_day(report_day)),
        render_section(
            dataset, report_day, report_day, "Day: {0}".format(display_day(report_day)),
            single_day=report_day, missing_for=report_day, lang="en",
        ),
        render_section(
            dataset, week_start, report_day,
            "7 days: {0}–{1}".format(display_day(week_start), display_day(report_day)), lang="en",
        ),
        render_section(dataset, None, None, total_heading_en, lang="en"),
        baidu_placeholder("en"),
    ]
    return bilingual("\n\n".join(sections), "\n\n".join(sections_en), report_day)


def help_text(lang="ru"):
    delay = (
        "You can add @habitat_footprint_bot to any command. "
        "Polling runs every 10 minutes, so a reply may take 10–20 minutes."
        if lang == "en" else
        "Можно добавить @habitat_footprint_bot к любой команде. "
        "Опрос запускается каждые 10 минут, поэтому возможна задержка ответа до 10–20 минут."
    )
    return delay


def collected_note(at, stale=False, lang="ru"):
    """Отметка времени сбора данных для ответов команд."""
    if at is None:
        return ""
    local = at.astimezone(MOSCOW_TZ)
    if lang == "en":
        stamp = local.strftime("%d %b %Y %H:%M")
        prefix = "⚠️ Data collected at: " if stale else "Data collected: "
        return "\n\n" + prefix + stamp + " Moscow time"
    stamp = local.strftime("%d.%m.%Y %H:%M")
    prefix = "⚠️ Данные на момент сборки: " if stale else "Данные собраны: "
    return "\n\n" + prefix + stamp + " МСК"


def render_command(command, dataset, today, collected_at=None, stale=False):
    if command == "today":
        body = render_section(
            dataset, today, today, "Сегодня по Москве: {0}".format(display_day(today)),
            single_day=today, missing_for=today,
        )
        body_en = render_section(
            dataset, today, today, "Today (Moscow): {0}".format(display_day(today)),
            single_day=today, missing_for=today, lang="en",
        )
    elif command == "week":
        start = today - dt.timedelta(days=6)
        body = render_section(
            dataset, start, today,
            "7 дней: {0}–{1}".format(display_day(start), display_day(today)),
        )
        body_en = render_section(
            dataset, start, today,
            "7 days: {0}–{1}".format(display_day(start), display_day(today)), lang="en",
        )
    elif command == "total":
        heading = "Всего"
        heading_en = "All time"
        if dataset.first_day is not None:
            heading += " (с {0})".format(display_day(dataset.first_day))
            heading_en += " (since {0})".format(display_day(dataset.first_day))
        body = render_section(dataset, None, None, heading)
        body_en = render_section(dataset, None, None, heading_en, lang="en")
    else:
        raise ValueError("Неизвестная команда")
    return bilingual(
        body + "\n\n" + baidu_placeholder() + collected_note(collected_at, stale),
        body_en + "\n\n" + baidu_placeholder("en") + collected_note(collected_at, stale, "en"),
    )


def parse_command(text):
    """Принять команду без адреса или с адресом именно этого бота."""
    if not isinstance(text, str):
        return None
    match = re.match(r"^/([A-Za-z]+)(?:@([A-Za-z0-9_]+))?(?:\s|$)", text.strip())
    if not match:
        return None
    command, username = match.groups()
    command = command.lower()
    if command not in {"today", "week", "total", "help"}:
        return None
    if username is not None and username.casefold() != BOT_USERNAME.casefold():
        return None
    return command


def required_env(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError("Не задана переменная окружения " + name)
    return value


def digest_command():
    bot_token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    report_day = moscow_today()
    try:
        bot_token = required_env("TELEGRAM_BOT_TOKEN")
        chat_id = required_env("TELEGRAM_CHAT_ID")
        disk = YandexDisk(required_env("YANDEX_DISK_TOKEN"))
        telegram = Telegram(bot_token, chat_id)
        dataset = scan_dataset(disk)
        telegram.send(render_digest(dataset, report_day))
        print("Сводка за {0} отправлена.".format(report_day.isoformat()))
        return 0
    except Exception as exc:
        message = "⚠️ Ошибка сводки: " + safe_error(exc)
        print(message, file=sys.stderr)
        if bot_token and chat_id:
            try:
                Telegram(bot_token, chat_id).send(
                    with_fun(html.escape(message, quote=False), report_day)
                )
            except Exception as send_exc:
                print("Не удалось отправить ошибку сводки: " + safe_error(send_exc), file=sys.stderr)
        return 1


def acquire_dataset(path=CACHE_PATH, force=False):
    """Один скан за запуск: свежий кеш, иначе Яндекс Диск с сохранением кеша.
    При недоступном Диске допускается кеш не старше CACHE_MAX_AGE_MINUTES."""
    force = force or os.environ.get("HF_FORCE_REFRESH", "").strip().casefold() in {"1", "true", "yes"}
    updated_at = cache_updated_at(path)
    age = None if updated_at is None else max(0.0, (time.time() - updated_at) / 60)
    if not force and updated_at is not None and age is not None and age < CACHE_TTL_MINUTES:
        cached = load_dataset_cache(path)
        if cached is not None:
            print("Кеш данных: возраст {0} мин.".format(int(age)))
            return cached, dt.datetime.fromtimestamp(updated_at, dt.timezone.utc), False
    try:
        dataset = scan_dataset(YandexDisk(required_env("YANDEX_DISK_TOKEN")))
    except Exception as exc:
        if age is not None and age <= CACHE_MAX_AGE_MINUTES:
            cached = load_dataset_cache(path)
            if cached is not None:
                print("Яндекс Диск недоступен; использован кеш ({0} мин): {1}".format(int(age), safe_error(exc)))
                return cached, dt.datetime.fromtimestamp(updated_at, dt.timezone.utc), True
        raise
    try:
        save_dataset_cache(dataset, path)
        print("Данные собраны и сохранены в кеш.")
    except OSError as exc:
        print("Не удалось сохранить кеш данных: " + safe_error(exc), file=sys.stderr)
    return dataset, dt.datetime.now(dt.timezone.utc), False


def webhook_command(raw):
    """Обработать одно событие Telegram, доставленное через GitHub Actions.

    Реле (Cloudflare Worker) передаёт событие в client_payload workflow:
    {"update": {...}} — команда из чата, {"notify": true} — сигнал о новых
    точках (обновить кеш без отправки сообщений). Webhook сам подтверждает
    события Telegram, поэтому getUpdates/acknowledge здесь не нужны.
    """
    try:
        payload = json.loads(raw)
    except ValueError:
        raise RuntimeError("HF_CLIENT_PAYLOAD: неверный JSON") from None
    if not isinstance(payload, dict):
        raise RuntimeError("HF_CLIENT_PAYLOAD: ожидался объект JSON")
    if payload.get("notify"):
        acquire_dataset(force=bool(payload.get("force_refresh")))
        print("Кеш данных обновлён по сигналу о новых точках.")
        return 0
    update = payload.get("update")
    if not isinstance(update, dict):
        raise RuntimeError("HF_CLIENT_PAYLOAD: нет объекта update")
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    message = update.get("message")
    if not isinstance(message, dict):
        # Реле Worker передаёт компактную форму: {text, chat_id, update_id}.
        # Поддерживаем и исходный Telegram update с вложенным message.
        message = {"text": update.get("text"), "chat": {"id": update.get("chat_id")}}
    if str(message.get("chat", {}).get("id")) != chat_id:
        print("Событие из другого чата пропущено.")
        return 0
    command = parse_command(message.get("text"))
    if command is None:
        print("Событие не является поддерживаемой командой.")
        return 0
    telegram = Telegram(required_env("TELEGRAM_BOT_TOKEN"), chat_id)
    today = moscow_today()
    if command == "help":
        response = bilingual(help_text("ru"), help_text("en"))
    else:
        dataset, collected, stale = acquire_dataset(force=bool(payload.get("force_refresh")))
        response = render_command(command, dataset, today, collected, stale)
    telegram.send(response)
    print("Команда {0} обработана из webhook-события.".format(command))
    return 0


def poll_command():
    raw = os.environ.get("HF_CLIENT_PAYLOAD", "").strip()
    if raw and raw != "null":
        # Запуск по событию webhook/сигналу загрузки: одно событие, без getUpdates.
        try:
            return webhook_command(raw)
        except Exception as exc:
            print("Ошибка webhook-обработки: " + safe_error(exc), file=sys.stderr)
            return 1
    try:
        telegram = Telegram(
            required_env("TELEGRAM_BOT_TOKEN"), required_env("TELEGRAM_CHAT_ID")
        )
        updates = telegram.get_updates()
        if not updates:
            print("Новых событий нет.")
            return 0

        update_ids = [u.get("update_id") for u in updates]
        if any(not isinstance(update_id, int) for update_id in update_ids):
            raise RuntimeError("Telegram: события без update_id")
        today = moscow_today()
        answered = set()
        duplicates = 0
        dataset = collected = None
        stale = False
        processed_id = None

        try:
            for update_id, update in zip(update_ids, updates):
                message = update.get("message") or {}
                if str(message.get("chat", {}).get("id")) != telegram.chat_id:
                    processed_id = update_id
                    continue
                command = parse_command(message.get("text"))
                if command is None:
                    processed_id = update_id
                    continue
                if command in answered:
                    # Одинаковая команда в этом же пакете уже получила ответ.
                    duplicates += 1
                    processed_id = update_id
                    continue
                answered.add(command)
                try:
                    if command == "help":
                        response = bilingual(help_text("ru"), help_text("en"))
                    else:
                        if dataset is None:
                            dataset, collected, stale = acquire_dataset()
                        response = render_command(command, dataset, today, collected, stale)
                    telegram.send(response)
                except Exception as exc:
                    error = "⚠️ Ошибка команды: " + html.escape(safe_error(exc), quote=False)
                    print(error, file=sys.stderr)
                    telegram.send(with_fun(error))
                processed_id = update_id
        except Exception:
            # Не теряем уже обработанную часть пакета, а сбойную команду
            # оставляем неподтверждённой для следующего запуска.
            try:
                if processed_id is not None:
                    telegram.acknowledge(processed_id + 1)
            except Exception as ack_exc:
                print("Не удалось подтвердить обработанные события: " + safe_error(ack_exc), file=sys.stderr)
            raise
        if processed_id is not None:
            telegram.acknowledge(processed_id + 1)
        print(
            "Обработано команд: {0}; дубликатов пропущено: {1}; события подтверждены.".format(
                len(answered), duplicates
            )
        )
        return 0
    except Exception as exc:
        print("Ошибка опроса: " + safe_error(exc), file=sys.stderr)
        return 1


def telegram_webhook_cli(action):
    """Управление webhook бота: info | set | delete (запуск из GitHub Actions)."""
    telegram = Telegram(required_env("TELEGRAM_BOT_TOKEN"), os.environ.get("TELEGRAM_CHAT_ID", "0"))
    if action == "info":
        info = telegram.call("getWebhookInfo")
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0
    if action == "delete":
        print(telegram.call("deleteWebhook", drop_pending_updates="false"))
        return 0
    if action == "set":
        url = required_env("WORKER_URL").rstrip("/")
        secret = required_env("TELEGRAM_WEBHOOK_SECRET")
        result = telegram.call(
            "setWebhook",
            url=url,
            secret_token=secret,
            allowed_updates=json.dumps(["message"]),
            drop_pending_updates="false",
        )
        print(result)
        return 0
    raise ValueError("Неизвестное действие: " + action)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("digest", help="двуязычная сводка за текущий московский день")
    subparsers.add_parser("poll", help="обработать команды Telegram")
    webhook = subparsers.add_parser("webhook", help="управление Telegram webhook")
    webhook.add_argument("action", choices=("info", "set", "delete"))
    args = parser.parse_args(argv)
    if args.command == "digest":
        return digest_command()
    if args.command == "webhook":
        try:
            return telegram_webhook_cli(args.action)
        except Exception as exc:
            print("Ошибка webhook: " + safe_error(exc), file=sys.stderr)
            return 1
    return poll_command()


if __name__ == "__main__":
    sys.exit(main())
