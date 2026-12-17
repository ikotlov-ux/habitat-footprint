#!/usr/bin/env python3
"""Проверки алгоритмов daily_report без сети и секретов (stdlib unittest)."""

import argparse
import datetime as dt
import pathlib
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
