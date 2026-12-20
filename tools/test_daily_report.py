#!/usr/bin/env python3
"""Проверки алгоритмов daily_report без сети и секретов (stdlib unittest)."""

import argparse
import datetime as dt
import json
import os
import pathlib
import tempfile
import time
import unittest
from unittest import mock

import daily_report as report


class FakeDisk:
    """Маленькая in-memory копия нужной части REST-дерева Яндекс Диска."""

    def __init__(self, tree, texts=None):
        self.tree = tree
        self.texts = texts or {}
        self.downloads = []

    def list_dir(self, path):
        return self.tree[path]

    def download_text(self, path):
        self.downloads.append(path)
        return self.texts[path]


def directory(name):
    return {"type": "dir", "name": name}


def csv_file(name):
    return {"type": "file", "name": name}


def make_dataset():
    dataset = report.Dataset()
    dataset.first_day = dt.date(2026, 12, 1)
    dataset.observers["Kotlov"] = {
        dt.date(2026, 12, 16): report.DayStats(
            points=2, snow=1, photos_arrived=3, photos_taken=4,
            tracks=1, files=3, point_csvs=1, gpx_files=1,
        )
    }
    return dataset


def write_cache(path, dataset, age_minutes=0):
    payload = report.dataset_to_json(dataset)
    payload["updated_at"] = int(time.time()) - age_minutes * 60
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)


class ReportTests(unittest.TestCase):
    def test_fun_pool_and_deterministic_digest(self):
        self.assertGreaterEqual(len(report.FUN_LINES), 30)
        self.assertEqual(len(report.FUN_LINES), len(set(report.FUN_LINES)))
        self.assertTrue(all(len(line) <= 120 for line in report.FUN_LINES))
        self.assertTrue(all("⚠" not in line and "❌" not in line for line in report.FUN_LINES))
        day = dt.date(2026, 12, 15)
        self.assertEqual(report.fun_for_date(day), report.fun_for_date(day))

    def test_moscow_date_boundary(self):
        utc = dt.timezone.utc
        self.assertEqual(
            report.moscow_today(dt.datetime(2026, 12, 15, 20, 59, tzinfo=utc)),
            dt.date(2026, 12, 15),
        )
        self.assertEqual(
            report.moscow_today(dt.datetime(2026, 12, 15, 21, 0, tzinfo=utc)),
            dt.date(2026, 12, 16),
        )

    def test_digest_uses_current_moscow_day_and_labels(self):
        dataset = report.Dataset()
        with mock.patch.object(report, "moscow_today", return_value=dt.date(2026, 12, 16)), \
                mock.patch.object(report, "scan_dataset", return_value=dataset), \
                mock.patch.object(report, "YandexDisk"), mock.patch.object(report, "Telegram") as telegram_class:
            telegram = telegram_class.return_value
            with mock.patch.dict("os.environ", {
                "TELEGRAM_BOT_TOKEN": "not-a-real-token",
                "TELEGRAM_CHAT_ID": "-100200",
                "YANDEX_DISK_TOKEN": "not-a-real-disk-token",
            }, clear=True):
                self.assertEqual(report.digest_command(), 0)
        text = telegram.send.call_args.args[0]
        self.assertIn("Отчётный день по Москве (UTC+3): 16.12.2026", text)
        self.assertIn("Данных за 16.12.2026 не поступало", text)
        self.assertNotIn("Бастак", text)
        self.assertNotIn("15.12.2026", text)
        self.assertIn("<b>English</b>", text)
        self.assertIn("Report day (Moscow, UTC+3): 16.12.2026", text)
        self.assertIn("No data received for 16.12.2026", text)
        self.assertIn("/week — last 7 days, including today", text)
        self.assertTrue(text.rstrip().endswith("/help — this list"))

    def test_commands_and_english_repeat_all_report_data(self):
        dataset = report.Dataset()
        dataset.first_day = dt.date(2026, 12, 16)
        dataset.observers["Kotlov"] = {
            dt.date(2026, 12, 16): report.DayStats(
                points=2, snow=1, photos_arrived=3, photos_taken=4,
                tracks=1, files=3, point_csvs=1, gpx_files=1,
            )
        }
        text = report.render_digest(dataset, dt.date(2026, 12, 16))
        self.assertEqual(text.count("points 2 (snow: 1), photos 3/4, animal signs 1"), 6)
        self.assertIn("photos have not finished uploading (taken 4, arrived 3)", text)
        self.assertIn("All time (since 16.12.2026)", text)
        self.assertIn("Baidu Netdisk: no data yet", text)
        self.assertLess(text.index("<b>Команды бота</b>"), text.index("<b>English</b>"))
        self.assertTrue(text.rstrip().endswith("/help — this list"))
        for command in ("today", "week", "total"):
            response = report.render_command(command, dataset, dt.date(2026, 12, 16))
            self.assertIn("<b>English</b>", response)
            self.assertIn("animal signs 1", response)
            self.assertTrue(response.rstrip().endswith("/help — this list"))

    def test_folder_date_formats_and_invalid_names(self):
        self.assertEqual(report.parse_day_folder("09-12-26"), dt.date(2026, 12, 9))
        self.assertEqual(report.parse_day_folder("2026-12-09"), dt.date(2026, 12, 9))
        self.assertIsNone(report.parse_day_folder("31-02-26"))
        self.assertIsNone(report.parse_day_folder("notes"))

    def test_commands_without_or_with_exact_bot_username(self):
        for name in ("today", "week", "total", "help"):
            self.assertEqual(report.parse_command("/" + name), name)
            self.assertEqual(report.parse_command("/" + name + "@habitat_footprint_bot"), name)
        self.assertIsNone(report.parse_command("/today@another_bot"))
        self.assertIsNone(report.parse_command("просто сообщение"))
        self.assertIsNone(report.parse_command(None))

    def test_old_and_new_day_folders_are_summed(self):
        root = report.DISK_ROOT
        kotlov = root + "/Kotlov"
        old = kotlov + "/09-12-26"
        new = kotlov + "/2026-12-09"
        empty = kotlov + "/10-12-26"
        texts = {
            old + "/Kotlov-26-12-09.csv": "point_no,observer\n1,Kotlov\n",
            old + "/Kotlov-26-12-09-snow.csv": "point_no,height_mean_cm\n1,12\n1,13\n",
            old + "/Kotlov-26-12-09-animals.csv": "point_no,animal_id\n1,boar\n",
            new + "/Kotlov-2026-12-09.csv": (
                "point_no,observer,has_snow\n1,Kotlov,1\n2,Kotlov,0\n"
            ),
            new + "/Kotlov-2026-12-09-photos.csv": (
                "filename,observer\na.jpg,Kotlov\nb.jpg,Kotlov\n"
            ),
            new + "/Kotlov-2026-12-09-animals.csv": "point_no,animal_id\n",
        }
        tree = {
            root: [directory("Kotlov")],
            kotlov: [directory("09-12-26"), directory("2026-12-09"), directory("10-12-26")],
            old: [
                csv_file("Kotlov-26-12-09.csv"),
                csv_file("Kotlov-26-12-09-snow.csv"),
                csv_file("Kotlov-26-12-09-animals.csv"),
            ],
            new: [
                csv_file("Kotlov-2026-12-09.csv"),
                csv_file("Kotlov-2026-12-09-photos.csv"),
                csv_file("Kotlov-2026-12-09-animals.csv"),
                directory("photos"),
            ],
            new + "/photos": [
                {"type": "file", "name": "a.JPG"},
                {"type": "file", "name": "ignore.txt"},
            ],
            empty: [],
        }
        disk = FakeDisk(tree, texts)
        dataset = report.scan_dataset(disk)
        day = dt.date(2026, 12, 9)
        stats = dataset.observers["Kotlov"][day]
        self.assertEqual(stats.points, 3)
        self.assertEqual(stats.snow, 2)  # Не складываем два альтернативных способа учёта снега.
        self.assertEqual(stats.photos_arrived, 1)
        self.assertEqual(stats.photos_taken, 2)
        self.assertEqual(stats.tracks, 1)
        self.assertNotIn(dt.date(2026, 12, 10), dataset.observers["Kotlov"])
        self.assertEqual(dataset.first_day, day)
        text = report.render_digest(dataset, day)
        self.assertIn("точки 3 (снег: 2), фото 1/2, следы 1", text)
        self.assertIn("⚠️ Kotlov: фото не догрузились (снято 2, дошло 1)", text)
        self.assertIn("⚠️ Kotlov 09.12.2026: нет файлов дня (CSV/GPX)", text)
        self.assertNotIn("10.12.2026: нет файлов дня", text)
        self.assertIn("百度网盘: ещё нет данных", text)

    def test_missing_active_observer_and_html_escaping(self):
        dataset = report.Dataset()
        dataset.observers["A&B"] = {
            dt.date(2026, 12, 14): report.DayStats(
                points=1, snow=1, files=2, point_csvs=1, gpx_files=1,
            )
        }
        text = report.render_digest(dataset, dt.date(2026, 12, 15))
        self.assertIn("Данных за 15.12.2026 не поступало", text)
        self.assertIn("❌ A&amp;B: за день нет данных", text)
        self.assertEqual(text.count("<b>Итого:</b>"), 3)

    def test_only_configured_chat_can_send(self):
        bot = mock.Mock()
        bot.chat_id = "-100200"
        bot.get_updates.return_value = [
            {"update_id": 1, "message": {"chat": {"id": 123}, "text": "/help"}},
        ]
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot):
            result = report.poll_command()
        self.assertEqual(result, 0)
        self.assertFalse(bot.send.called)
        bot.acknowledge.assert_called_once_with(2)

    def test_help_answers_in_configured_chat_and_acknowledges(self):
        bot = mock.Mock()
        bot.chat_id = "-100200"
        bot.get_updates.return_value = [
            {"update_id": 41, "message": {"chat": {"id": -100200}, "text": "/help"}},
            {"update_id": 42, "message": {"chat": {"id": -100200}, "text": "обычный текст"}},
        ]
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot):
            self.assertEqual(report.poll_command(), 0)
        response = bot.send.call_args.args[0]
        self.assertIn("/today", response)
        self.assertIn("/total", response)
        self.assertIn("Можно добавить @habitat_footprint_bot", response)
        self.assertIn("<b>English</b>", response)
        self.assertIn("You can add @habitat_footprint_bot", response)
        self.assertTrue(response.rstrip().endswith("/help — this list"))
        russian = response.split("<b>English</b>")[0]
        self.assertIn(russian.rstrip().split("\n\n")[-2], report.FUN_LINES)
        bot.acknowledge.assert_called_once_with(43)

    def test_empty_updates_do_not_require_disk_token(self):
        bot = mock.Mock()
        bot.chat_id = "-100200"
        bot.get_updates.return_value = []
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot):
            self.assertEqual(report.poll_command(), 0)
        bot.send.assert_not_called()
        bot.acknowledge.assert_not_called()

    def test_secret_values_are_removed_from_errors(self):
        with mock.patch.dict("os.environ", {"YANDEX_DISK_TOKEN": "private-value"}, clear=True):
            self.assertNotIn(
                "private-value",
                report.safe_error(RuntimeError("private-value https://example.test/private")),
            )

    def test_request_retries_with_required_delays(self):
        import urllib.error

        with mock.patch.object(
            report.urllib.request, "urlopen",
            side_effect=urllib.error.URLError("offline"),
        ) as urlopen, mock.patch.object(report.time, "sleep") as sleep:
            with self.assertRaisesRegex(RuntimeError, "Тест"):
                report.request_bytes("Тест", "https://invalid.test/without-secrets")
        self.assertEqual(urlopen.call_count, 4)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [5, 15, 45])

    def test_failed_command_is_not_acknowledged(self):
        bot = mock.Mock()
        bot.chat_id = "-100200"
        bot.get_updates.return_value = [
            {"update_id": 41, "message": {"chat": {"id": -100200}, "text": "/help"}},
            {"update_id": 42, "message": {"chat": {"id": -100200}, "text": "/today"}},
        ]
        bot.send.side_effect = [None, RuntimeError("offline"), RuntimeError("offline")]
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot):
            self.assertEqual(report.poll_command(), 1)
        bot.acknowledge.assert_called_once_with(42)

    def test_first_failed_command_keeps_the_whole_batch(self):
        bot = mock.Mock()
        bot.chat_id = "-100200"
        bot.get_updates.return_value = [
            {"update_id": 41, "message": {"chat": {"id": -100200}, "text": "/today"}},
        ]
        bot.send.side_effect = RuntimeError("offline")
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
            "YANDEX_DISK_TOKEN": "disk-private-value",
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot), mock.patch.object(
            report, "scan_dataset", side_effect=RuntimeError("offline"),
        ):
            self.assertEqual(report.poll_command(), 1)
        bot.acknowledge.assert_not_called()

    def test_dataset_cache_roundtrip_and_validation(self):
        payload = report.dataset_to_json(make_dataset())
        restored = report.dataset_from_json(payload)
        self.assertEqual(restored.first_day, dt.date(2026, 12, 1))
        stats = restored.observers["Kotlov"][dt.date(2026, 12, 16)]
        self.assertEqual(
            (stats.points, stats.snow, stats.photos_arrived, stats.photos_taken, stats.tracks),
            (2, 1, 3, 4, 1),
        )
        self.assertIsNone(report.dataset_from_json({"version": report.CACHE_VERSION + 1}))
        self.assertIsNone(report.dataset_from_json({"version": report.CACHE_VERSION}))
        self.assertIsNone(report.dataset_from_json({"version": report.CACHE_VERSION, "observers": []}))

    def test_fresh_cache_avoids_disk_scan(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "dataset-cache.json")
            write_cache(path, make_dataset(), age_minutes=5)
            with mock.patch.dict("os.environ", {"YANDEX_DISK_TOKEN": "disk"}, clear=True), mock.patch.object(
                report, "scan_dataset", side_effect=AssertionError("диск не должен читаться"),
            ):
                dataset, collected, stale = report.acquire_dataset(path)
        self.assertFalse(stale)
        self.assertIsNotNone(collected)
        self.assertEqual(dataset.observers["Kotlov"][dt.date(2026, 12, 16)].points, 2)

    def test_stale_cache_triggers_one_scan_and_saves(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "dataset-cache.json")
            write_cache(path, make_dataset(), age_minutes=report.CACHE_TTL_MINUTES + 5)
            with mock.patch.dict("os.environ", {"YANDEX_DISK_TOKEN": "disk"}, clear=True), mock.patch.object(
                report, "YandexDisk", return_value=mock.Mock(),
            ), mock.patch.object(report, "scan_dataset", return_value=make_dataset()) as scan:
                dataset, collected, stale = report.acquire_dataset(path)
            self.assertEqual(scan.call_count, 1)
            self.assertFalse(stale)
            self.assertIsNotNone(report.load_dataset_cache(path))

    def test_force_refresh_ignores_fresh_cache(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict("os.environ", {
            "YANDEX_DISK_TOKEN": "disk", "HF_FORCE_REFRESH": "true",
        }, clear=True), mock.patch.object(report, "YandexDisk", return_value=mock.Mock()), mock.patch.object(
            report, "scan_dataset", return_value=make_dataset(),
        ) as scan:
            path = os.path.join(tmp, "dataset-cache.json")
            write_cache(path, make_dataset(), age_minutes=1)
            report.acquire_dataset(path)
        self.assertEqual(scan.call_count, 1)

    def test_unavailable_disk_falls_back_to_recent_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "dataset-cache.json")
            write_cache(path, make_dataset(), age_minutes=report.CACHE_MAX_AGE_MINUTES - 10)
            with mock.patch.dict("os.environ", {"YANDEX_DISK_TOKEN": "disk"}, clear=True), mock.patch.object(
                report, "scan_dataset", side_effect=RuntimeError("offline"),
            ):
                dataset, collected, stale = report.acquire_dataset(path)
        self.assertTrue(stale)
        self.assertIsNotNone(collected)
        self.assertEqual(dataset.observers["Kotlov"][dt.date(2026, 12, 16)].points, 2)

    def test_very_old_cache_is_not_used_when_disk_is_down(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "dataset-cache.json")
            write_cache(path, make_dataset(), age_minutes=report.CACHE_MAX_AGE_MINUTES + 10)
            with mock.patch.dict("os.environ", {"YANDEX_DISK_TOKEN": "disk"}, clear=True), mock.patch.object(
                report, "scan_dataset", side_effect=RuntimeError("offline"),
            ):
                with self.assertRaises(RuntimeError):
                    report.acquire_dataset(path)

    def test_invalid_cache_json_is_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "dataset-cache.json")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("не json")
            with mock.patch.dict("os.environ", {"YANDEX_DISK_TOKEN": "disk"}, clear=True), mock.patch.object(
                report, "YandexDisk", return_value=mock.Mock(),
            ), mock.patch.object(report, "scan_dataset", return_value=make_dataset()):
                dataset, collected, stale = report.acquire_dataset(path)
        self.assertFalse(stale)
        self.assertEqual(dataset.observers["Kotlov"][dt.date(2026, 12, 16)].points, 2)

    def test_duplicate_commands_get_one_response(self):
        bot = mock.Mock()
        bot.chat_id = "-100200"
        bot.get_updates.return_value = [
            {"update_id": 50 + i, "message": {"chat": {"id": -100200}, "text": "/today"}}
            for i in range(4)
        ]
        collected = dt.datetime(2026, 12, 17, 16, 45, tzinfo=dt.timezone.utc)
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot), mock.patch.object(
            report, "acquire_dataset", return_value=(make_dataset(), collected, False),
        ) as acquire:
            self.assertEqual(report.poll_command(), 0)
        self.assertEqual(acquire.call_count, 1)
        self.assertEqual(bot.send.call_count, 1)
        response = bot.send.call_args.args[0]
        self.assertIn("Данные собраны: 17.12.2026 19:45 МСК", response)
        self.assertIn("Data collected: 17 Dec 2026 19:45 Moscow time", response)
        self.assertTrue(response.rstrip().endswith("/help — this list"))
        bot.acknowledge.assert_called_once_with(54)

    def test_command_response_shows_collection_time_and_stale_warning(self):
        collected = dt.datetime(2026, 12, 17, 16, 45, tzinfo=dt.timezone.utc)
        response = report.render_command("today", make_dataset(), dt.date(2026, 12, 17), collected)
        self.assertIn("Данные собраны: 17.12.2026 19:45 МСК", response)
        self.assertIn("Data collected: 17 Dec 2026 19:45 Moscow time", response)
        self.assertTrue(response.rstrip().endswith("/help — this list"))
        stale = report.render_command("today", make_dataset(), dt.date(2026, 12, 17), collected, True)
        self.assertIn("⚠️ Данные на момент сборки: 17.12.2026 19:45 МСК", stale)
        self.assertIn("⚠️ Data collected at: 17 Dec 2026 19:45 Moscow time", stale)
        plain = report.render_command("today", make_dataset(), dt.date(2026, 12, 17))
        self.assertNotIn("Данные собраны", plain)

    def test_webhook_payload_answers_command(self):
        bot = mock.Mock()
        bot.chat_id = "-100200"
        payload = json.dumps({
            "update": {
                "update_id": 7,
                "text": "/today@habitat_footprint_bot",
                "chat_id": "-100200",
            }
        })
        collected = dt.datetime(2026, 12, 20, 7, 53, tzinfo=dt.timezone.utc)
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
            "HF_CLIENT_PAYLOAD": payload,
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot), mock.patch.object(
            report, "acquire_dataset", return_value=(make_dataset(), collected, False),
        ) as acquire:
            self.assertEqual(report.poll_command(), 0)
        acquire.assert_called_once_with(force=False)
        self.assertEqual(bot.send.call_count, 1)
        self.assertIn("Данные собраны", bot.send.call_args.args[0])

    def test_webhook_notify_refreshes_cache_without_sending(self):
        bot = mock.Mock()
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
            "HF_CLIENT_PAYLOAD": json.dumps({"notify": True, "force_refresh": True}),
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot), mock.patch.object(
            report, "acquire_dataset", return_value=(make_dataset(), None, False),
        ) as acquire:
            self.assertEqual(report.poll_command(), 0)
        acquire.assert_called_once_with(force=True)
        bot.send.assert_not_called()

    def test_webhook_ignores_other_chats_and_non_commands(self):
        bot = mock.Mock()
        bot.chat_id = "-100200"
        payload = json.dumps({
            "update": {"update_id": 8, "message": {"chat": {"id": -999}, "text": "/today"}}
        })
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
            "HF_CLIENT_PAYLOAD": payload,
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot), mock.patch.object(
            report, "acquire_dataset",
        ) as acquire:
            self.assertEqual(report.poll_command(), 0)
        acquire.assert_not_called()
        bot.send.assert_not_called()

    def test_poll_with_null_client_payload_uses_get_updates(self):
        bot = mock.Mock()
        bot.chat_id = "-100200"
        bot.get_updates.return_value = []
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
            "HF_CLIENT_PAYLOAD": "null",
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot):
            self.assertEqual(report.poll_command(), 0)
        bot.get_updates.assert_called_once()

    def test_long_messages_are_split_on_lines(self):
        lines = ["строка " + str(i) + " " + "я" * 100 for i in range(100)]
        parts = report.split_telegram_message("\n".join(lines))
        self.assertGreater(len(parts), 1)
        self.assertTrue(all(0 < len(part) <= 4096 for part in parts))
        self.assertEqual("\n".join(parts), "\n".join(lines))

    def test_digest_error_is_sent_without_secret(self):
        bot = mock.Mock()
        with mock.patch.dict("os.environ", {
            "TELEGRAM_BOT_TOKEN": "not-a-real-token",
            "TELEGRAM_CHAT_ID": "-100200",
            "YANDEX_DISK_TOKEN": "disk-private-value",
        }, clear=True), mock.patch.object(report, "Telegram", return_value=bot), mock.patch.object(
            report, "scan_dataset", side_effect=RuntimeError("сбой disk-private-value"),
        ):
            self.assertEqual(report.digest_command(), 1)
        error_message = bot.send.call_args.args[0]
        self.assertIn("⚠️ Ошибка сводки:", error_message)
        self.assertNotIn("disk-private-value", error_message)
        self.assertIn("[скрыто]", error_message)
        self.assertIn(error_message.split("\n\n")[-1], report.FUN_LINES)


class LocalDisk:
    """Read-only адаптер для проверки алгоритмов на локальной копии Диска."""

    def __init__(self, root):
        self.root = pathlib.Path(root)

    def local_path(self, path):
        parts = pathlib.PurePosixPath(path).parts
        if parts[:3] != ("disk:", "IPEE", "Habitat32"):
            raise ValueError("Путь вне IPEE/Habitat32")
        return self.root.joinpath(*parts[3:])

    def list_dir(self, path):
        return [
            {"type": "dir" if item.is_dir() else "file", "name": item.name}
            for item in sorted(self.local_path(path).iterdir(), key=lambda p: p.name)
        ]

    def download_text(self, path):
        return self.local_path(path).read_text(encoding="utf-8-sig")


def check_local(root):
    dataset = report.scan_dataset(LocalDisk(root))
    if not dataset.observers:
        raise RuntimeError("В локальном дереве не найдено данных наблюдателей")
    text = report.render_digest(dataset, report.moscow_today())
    parts = report.split_telegram_message(text)
    print(
        "Локальная проверка: {0} наблюдателей, первая дата {1}, сводка {2} символов, сообщений {3}.".format(
            len(dataset.observers), dataset.first_day, len(text), len(parts),
        )
    )
    for observer, days in sorted(dataset.observers.items()):
        total = report.aggregate(days)
        print(observer + ": " + report.stats_line(total))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local-root", help="read-only проверка на локальной копии Диска")
    args, unittest_args = parser.parse_known_args()
    if args.local_root:
        check_local(args.local_root)
    else:
        unittest.main(argv=[__file__] + unittest_args)
