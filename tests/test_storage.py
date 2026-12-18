"""Unit tests for Task Manager data storage and business logic."""
from __future__ import annotations

from datetime import datetime, timezone
import importlib.util
from pathlib import Path
import sys
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

# Mock homeassistant module hierarchy for local testing
def mock_slugify(val):
    import re
    return re.sub(r"[^a-zA-Z0-9_]+", "_", str(val).lower()).strip("_")

def dummy_callback(func):
    return func

ha_mock = MagicMock()
ha_mock.callback = dummy_callback
core_mock = MagicMock()
core_mock.callback = dummy_callback

dt_mock = MagicMock()
dt_mock.now.return_value = datetime(2026, 9, 26, 12, 0, 0, tzinfo=timezone.utc)
dt_mock.DEFAULT_TIME_ZONE = timezone.utc

util_mock = sys.modules.get("homeassistant.util") or MagicMock()
util_mock.dt = dt_mock
util_mock.slugify = mock_slugify

ws_mock = sys.modules.get("homeassistant.components.websocket_api") or MagicMock()
ws_mock.websocket_command = lambda schema: (lambda func: func)
ws_mock.async_response = lambda func: func
components_mock = sys.modules.get("homeassistant.components") or MagicMock()
components_mock.websocket_api = ws_mock

sys.modules["homeassistant"] = ha_mock
sys.modules["homeassistant.core"] = core_mock
sys.modules["homeassistant.components"] = components_mock
sys.modules["homeassistant.components.websocket_api"] = ws_mock
sys.modules["homeassistant.helpers"] = ha_mock
sys.modules["homeassistant.helpers.dispatcher"] = ha_mock
sys.modules["homeassistant.helpers.storage"] = ha_mock
sys.modules["homeassistant.util"] = util_mock
sys.modules["homeassistant.util.dt"] = dt_mock

project_root = Path(__file__).parent.parent

pkg_mock = MagicMock()
pkg_mock.__path__ = [str(project_root / "custom_components" / "task_manager")]
sys.modules["custom_components"] = MagicMock()
sys.modules["custom_components.task_manager"] = pkg_mock

const_spec = importlib.util.spec_from_file_location(
    "custom_components.task_manager.const",
    project_root / "custom_components" / "task_manager" / "const.py",
)
const_mod = importlib.util.module_from_spec(const_spec)
sys.modules["custom_components.task_manager.const"] = const_mod
const_spec.loader.exec_module(const_mod)

providers_spec = importlib.util.spec_from_file_location(
    "custom_components.task_manager.providers",
    project_root / "custom_components" / "task_manager" / "providers.py",
)
providers_mod = importlib.util.module_from_spec(providers_spec)
sys.modules["custom_components.task_manager.providers"] = providers_mod
providers_spec.loader.exec_module(providers_mod)

storage_spec = importlib.util.spec_from_file_location(
    "custom_components.task_manager.storage",
    project_root / "custom_components" / "task_manager" / "storage.py",
)
storage_mod = importlib.util.module_from_spec(storage_spec)
sys.modules["custom_components.task_manager.storage"] = storage_mod
storage_spec.loader.exec_module(storage_mod)

TaskManagerData = storage_mod.TaskManagerData
TaskManagerStorage = storage_mod.TaskManagerStorage
calculate_next_due_date = storage_mod.calculate_next_due_date
is_thing_threshold_reached = storage_mod.is_thing_threshold_reached
get_warranty_status = storage_mod.get_warranty_status
is_part_low_stock = storage_mod.is_part_low_stock
FAR_FUTURE_DUE_DATE = const_mod.FAR_FUTURE_DUE_DATE


class TestTaskManagerStorage(unittest.TestCase):
    """Test suite for Task Manager storage and logic."""

    def setUp(self):
        """Set up fresh data container for each test."""
        self.data = TaskManagerData()

    def test_default_data_initialization(self):
        """Test default dataset initialization."""
        self.assertGreaterEqual(len(self.data.users), 1)
        self.assertGreaterEqual(len(self.data.things), 3)
        self.assertGreaterEqual(len(self.data.labels), 6)
        self.assertEqual(len(self.data.tasks), 0)
        self.assertTrue(self.data.settings.get("gamification_enabled"))

    def test_member_home_assistant_user_link(self):
        """Persist links and support linking and unlinking older members."""
        member = self.data.create_user({"name": "Alex", "ha_user_id": "ha-alex"})
        legacy_member = {"id": "legacy", "name": "Sam"}
        self.data.users.append(legacy_member)
        self.data.update_user("legacy", {"ha_user_id": "ha-sam"})

        restored = TaskManagerData()
        restored.import_data(self.data.to_dict())
        restored.update_user(member["id"], {"name": "Alex Updated"})
        self.assertEqual(restored.get_user(member["id"])["ha_user_id"], "ha-alex")
        self.assertEqual(restored.get_user("legacy")["ha_user_id"], "ha-sam")
        restored.update_user("legacy", {"ha_user_id": None})
        self.assertIsNone(restored.get_user("legacy")["ha_user_id"])

    def test_create_and_get_task(self):
        """Test task creation and retrieval."""
        task = self.data.create_task({
            "title": "Clean kitchen counters",
            "description": "Wipe with disinfectant",
            "priority": "p2",
            "points": 15,
            "subtasks": ["Spray cleaner", "Wipe dry"],
        })
        self.assertIsNotNone(task.get("id"))
        self.assertEqual(task["title"], "Clean kitchen counters")
        self.assertEqual(task["status"], "pending")
        self.assertEqual(len(task["subtasks"]), 2)
        self.assertEqual(task["points"], 15)

        retrieved = self.data.get_task(task["id"])
        self.assertEqual(retrieved["id"], task["id"])

    def test_update_task(self):
        """Test task updating."""
        task = self.data.create_task({"title": "Vacuum living room"})
        t_id = task["id"]

        updated = self.data.update_task(t_id, {
            "title": "Vacuum entire ground floor",
            "priority": "p1",
            "subtasks": ["Living room", "Hallway"],
        })
        self.assertEqual(updated["title"], "Vacuum entire ground floor")
        self.assertEqual(updated["priority"], "p1")
        self.assertEqual(len(updated["subtasks"]), 2)

    def test_complete_non_recurring_task(self):
        """Test completing a non-recurring task awards points and marks status completed."""
        user = self.data.users[0]
        initial_points = user.get("points", 0)

        task = self.data.create_task({
            "title": "Dust shelves",
            "points": 20,
            "current_assignee": user["id"],
        })

        completed = self.data.complete_task(task["id"], user_id=user["id"])
        self.assertEqual(completed["status"], "completed")
        self.assertIsNotNone(completed["completed_at"])
        self.assertEqual(completed["completed_by"], user["id"])

        # Check points awarded
        updated_user = self.data.get_user(user["id"])
        self.assertEqual(updated_user["points"], initial_points + 20)
        self.assertEqual(updated_user["completed_count"], 1)
        self.assertEqual(updated_user["streak"], 1)

    def test_complete_recurring_task_smart_subtask_reset(self):
        """Test recurring tasks advance due date and automatically reset subtasks."""
        task = self.data.create_task({
            "title": "Take out trash",
            "due_date": "2026-09-26",
            "recurrence": {
                "enabled": True,
                "type": "daily",
                "interval": 2,
                "based_on": "due_date",
            },
            "subtasks": ["Recycling", "Compost"],
        })
        t_id = task["id"]

        # Check off a subtask first
        subtask_id = task["subtasks"][0]["id"]
        self.data.update_subtask(t_id, subtask_id, completed=True)
        self.assertTrue(self.data.get_task(t_id)["subtasks"][0]["completed"])

        # Complete recurring task
        completed = self.data.complete_task(t_id)
        # Status should remain pending for next occurrence
        self.assertEqual(completed["status"], "pending")
        self.assertEqual(completed["due_date"], "2026-09-28")

        # Subtasks must be reset to False!
        for st in completed["subtasks"]:
            self.assertFalse(st["completed"])

    def test_assignee_rotation_round_robin(self):
        """Test assignee rotation cycles through members upon recurring completion."""
        user_a = self.data.create_user({"name": "Alice"})
        user_b = self.data.create_user({"name": "Bob"})

        task = self.data.create_task({
            "title": "Mow the lawn",
            "assignees": [user_a["id"], user_b["id"]],
            "current_assignee": user_a["id"],
            "rotation_mode": "round_robin",
            "recurrence": {
                "enabled": True,
                "type": "weekly",
                "interval": 1,
            },
        })

        # Complete first cycle
        self.data.complete_task(task["id"])
        updated = self.data.get_task(task["id"])
        self.assertEqual(updated["current_assignee"], user_b["id"])

        # Complete second cycle
        self.data.complete_task(task["id"])
        updated2 = self.data.get_task(task["id"])
        self.assertEqual(updated2["current_assignee"], user_a["id"])

    def test_linked_thing_reset_on_task_completion(self):
        """Test linked Thing counter resets to 0 when chore is completed."""
        thing = self.data.create_thing({
            "name": "Coffee Maker",
            "current_value": 85,
            "target_value": 100,
            "unit": "cups",
        })

        task = self.data.create_task({
            "title": "Descale Coffee Maker",
            "linked_thing_id": thing["id"],
            "thing_action": "reset",
        })

        self.data.complete_task(task["id"])

        updated_thing = self.data.get_thing(thing["id"])
        self.assertEqual(updated_thing["current_value"], 0)
        self.assertIsNotNone(updated_thing["last_reset"])

    def test_thing_auto_task_creation(self):
        """Test reaching Thing threshold automatically creates a maintenance task."""
        thing = self.data.create_thing({
            "name": "HVAC Filter",
            "current_value": 85,
            "target_value": 90,
            "unit": "days",
            "auto_task_creation": True,
            "auto_task_title": "Replace HVAC Filter Now",
        })

        # Increment past target
        self.data.update_thing_value(thing["id"], delta=10)

        # Verify auto task was generated
        auto_tasks = [t for t in self.data.tasks if t["title"] == "Replace HVAC Filter Now"]
        self.assertEqual(len(auto_tasks), 1)
        self.assertEqual(auto_tasks[0]["priority"], "p1")
        self.assertEqual(auto_tasks[0]["linked_thing_id"], thing["id"])

    def test_thing_update_value_with_none_arguments(self):
        """Test updating thing value when value or delta is explicitly None."""
        thing = self.data.create_thing({
            "name": "Coffee Machine",
            "current_value": 10,
        })
        # Delta update with value=None
        res = self.data.update_thing_value(thing["id"], delta=1, value=None)
        self.assertEqual(res["current_value"], 11)

        # Value update with delta=None
        res2 = self.data.update_thing_value(thing["id"], delta=None, value=25)
        self.assertEqual(res2["current_value"], 25)

    def test_labels_management(self):
        """Test label creation and deletion."""
        label = self.data.create_label({"name": "Garage", "color": "#f59e0b"})
        self.assertIsNotNone(self.data.get_label(label["id"]))

        # Assign label to task
        task = self.data.create_task({"title": "Clean workbench", "labels": [label["id"]]})
        self.assertIn(label["id"], task["labels"])

        # Delete label
        self.data.delete_label(label["id"])
        self.assertIsNone(self.data.get_label(label["id"]))
        self.assertNotIn(label["id"], self.data.get_task(task["id"])["labels"])

    def test_export_and_import(self):
        """Test data export and import backup functionality."""
        self.data.create_task({"title": "Task A"})
        exported = self.data.to_dict()

        new_data = TaskManagerData()
        new_data.import_data(exported)
        self.assertEqual(len(new_data.tasks), len(self.data.tasks))
        self.assertEqual(new_data.tasks[0]["title"], "Task A")

    def test_provider_management(self):
        """Test adding, listing, and removing external providers."""
        prov = self.data.add_provider("todo.google_groceries", "Groceries", "google_tasks", "mdi:google")
        self.assertEqual(prov["entity_id"], "todo.google_groceries")
        self.assertEqual(prov["name"], "Groceries")
        self.assertEqual(len(self.data.get_providers()), 1)

        # Update existing
        prov2 = self.data.add_provider("todo.google_groceries", "Updated Groceries")
        self.assertEqual(prov2["name"], "Updated Groceries")
        self.assertEqual(len(self.data.get_providers()), 1)

        # Remove provider
        ok = self.data.remove_provider("todo.google_groceries")
        self.assertTrue(ok)
        self.assertEqual(len(self.data.get_providers()), 0)

    def test_external_tasks_merge_and_overlay(self):
        """Test merging external tasks with local overlays."""
        self.data.add_provider("todo.test_list", "Test Provider", "todoist")
        self.data.external_tasks_cache["todo.test_list"] = [
            {
                "uid": "ext_item_123",
                "title": "Buy Milk",
                "description": "2% organic milk",
                "status": "pending",
                "due_date": "2026-09-30",
                "due_time": "14:00",
            }
        ]

        # Add overlay
        self.data.set_overlay("ext_item_123", {
            "points": 25,
            "priority": "p1",
            "assignees": ["user_household"],
        })

        all_tasks = self.data.get_all_tasks(include_external=True)
        # Should include default tasks + the external task
        ext_task = next((t for t in all_tasks if t.get("is_external")), None)
        self.assertIsNotNone(ext_task)
        self.assertEqual(ext_task["id"], "ext:todo.test_list:ext_item_123")
        self.assertEqual(ext_task["title"], "Buy Milk")
        self.assertEqual(ext_task["points"], 25)
        self.assertEqual(ext_task["priority"], "p1")
        self.assertEqual(ext_task["provider_name"], "Test Provider")
        self.assertEqual(ext_task["provider_type"], "todoist")

    def test_thing_threshold_operator_and_linkage(self):
        """Test threshold calculation for both >= and <= operators."""
        # GTE operator (count up)
        thing_gte = {
            "current_value": 50,
            "target_value": 100,
            "threshold_operator": ">=",
        }
        self.assertFalse(is_thing_threshold_reached(thing_gte))
        thing_gte["current_value"] = 100
        self.assertTrue(is_thing_threshold_reached(thing_gte))
        thing_gte["current_value"] = 105
        self.assertTrue(is_thing_threshold_reached(thing_gte))

        # LTE operator (countdown, e.g. vacuum brush life 100% -> 0%)
        thing_lte = {
            "current_value": 15,
            "target_value": 0,
            "threshold_operator": "<=",
        }
        self.assertFalse(is_thing_threshold_reached(thing_lte))
        thing_lte["current_value"] = 0
        self.assertTrue(is_thing_threshold_reached(thing_lte))
        thing_lte["current_value"] = -2
        self.assertTrue(is_thing_threshold_reached(thing_lte))

    def test_task_linked_to_thing_threshold_due_date_lifecycle(self):
        """Test full lifecycle of a task linked to a countdown Thing without time fallback."""
        # 1. Create a Thing with external_entity_id and countdown operator
        thing = self.data.create_thing({
            "name": "Roborock Main Brush",
            "external_entity_id": "sensor.p50_pro_ultra_main_brush_left",
            "threshold_operator": "<=",
            "target_value": 0,
            "initial_value": 100,
            "current_value": 45,
            "unit": "%",
        })
        self.assertEqual(thing["threshold_operator"], "<=")
        self.assertEqual(thing["initial_value"], 100)
        self.assertEqual(thing["external_entity_id"], "sensor.p50_pro_ultra_main_brush_left")

        # 2. Create a recurring task linked to this Thing, with no time schedule fallback
        task = self.data.create_task({
            "title": "Clean or replace main brush",
            "linked_thing_id": thing["id"],
            "recurrence": {
                "enabled": True,
                "type": "none",
                "interval": 1,
            },
        })
        # Since threshold is not reached yet (45 > 0) and no schedule fallback, due date is FAR_FUTURE_DUE_DATE
        self.assertEqual(task["due_date"], FAR_FUTURE_DUE_DATE)

        # 3. Simulate external sensor counting down and reaching threshold (0%)
        self.data.update_thing_value(thing["id"], value=0)

        # Pending linked task should automatically have its due_date pulled to today (2026-09-26)
        updated_task = self.data.get_task(task["id"])
        self.assertEqual(updated_task["due_date"], "2026-09-26")

        # 4. Complete the task
        self.data.complete_task(task["id"])

        # Thing's current value should reset to initial_value (100) because it's a countdown (<=)
        rechecked_thing = self.data.get_thing(thing["id"])
        self.assertEqual(rechecked_thing["current_value"], 100)

        # Recurring task remains pending, but its next due_date is set back to FAR_FUTURE_DUE_DATE
        rechecked_task = self.data.get_task(task["id"])
        self.assertEqual(rechecked_task["status"], "pending")
        self.assertEqual(rechecked_task["due_date"], FAR_FUTURE_DUE_DATE)

    def test_task_linked_to_thing_with_fallback_schedule(self):
        """Test task linked to Thing with a fallback time schedule."""
        thing = self.data.create_thing({
            "name": "Coffee Machine Descaling",
            "threshold_operator": ">=",
            "target_value": 100,
            "current_value": 20,
            "unit": "cups",
        })

        # Task linked to Thing with a weekly fallback schedule
        task = self.data.create_task({
            "title": "Descale Coffee Machine",
            "linked_thing_id": thing["id"],
            "due_date": "2026-09-26",
            "recurrence": {
                "enabled": True,
                "type": "weekly",
                "interval": 1,
                "based_on": "due_date",
            },
        })
        # Due date should remain the configured fallback date, not far future
        self.assertEqual(task["due_date"], "2026-09-26")

        # Complete task
        self.data.complete_task(task["id"])

        # Next due date should be calculated using the recurrence fallback (next week: 2026-10-03)
        updated_task = self.data.get_task(task["id"])
        self.assertEqual(updated_task["due_date"], "2026-10-03")
        self.assertEqual(updated_task["status"], "pending")

    def test_task_linked_to_thing_no_recurrence_waits_for_next_trigger(self):
        """Test task linked to Thing with NO recurrence enabled waits for next trigger upon completion."""
        thing = self.data.create_thing({
            "name": "Dehumidifier Tank",
            "threshold_operator": ">=",
            "target_value": 1,
            "current_value": 0,
            "unit": "full",
        })

        # Create task with recurrence completely disabled (as produced when user unchecks recurrence in UI)
        task = self.data.create_task({
            "title": "Empty dehumidifier tank",
            "linked_thing_id": thing["id"],
            "recurrence": {
                "enabled": False,
                "type": "none",
                "interval": 1,
            },
        })
        # Since threshold not reached and no fallback, due date is FAR_FUTURE_DUE_DATE
        self.assertEqual(task["due_date"], FAR_FUTURE_DUE_DATE)

        # Sensor triggers threshold
        self.data.update_thing_value(thing["id"], value=1)
        updated = self.data.get_task(task["id"])
        self.assertEqual(updated["due_date"], "2026-09-26")

        # User completes task
        completed = self.data.complete_task(task["id"])
        # Should NOT be marked 'completed' status! It should remain 'pending' and reset to FAR_FUTURE_DUE_DATE
        self.assertEqual(completed["status"], "pending")
        self.assertEqual(completed["due_date"], FAR_FUTURE_DUE_DATE)

        # Thing should be reset
        self.assertEqual(self.data.get_thing(thing["id"])["current_value"], 0.0)

    def test_thing_script_entity_crud(self):
        """Test creating and updating Thing with script_entity_id."""
        thing = self.data.create_thing({
            "name": "Roborock Main Brush",
            "script_entity_id": "script.reset_main_brush",
        })
        self.assertEqual(thing["script_entity_id"], "script.reset_main_brush")

        # Update script entity
        updated = self.data.update_thing(thing["id"], {"script_entity_id": "script.custom_reset"})
        self.assertEqual(updated["script_entity_id"], "script.custom_reset")

        # Remove script entity
        updated2 = self.data.update_thing(thing["id"], {"script_entity_id": None})
        self.assertIsNone(updated2["script_entity_id"])

    def test_duplicate_task(self):
        """Test duplicating a task creates an independent copy."""
        task = self.data.create_task({
            "title": "Clean oven",
            "description": "Use special spray",
            "priority": "p2",
            "points": 20,
            "reminders": [15, 60],
            "subtasks": [{"id": "s1", "title": "Spray walls", "completed": True}],
        })
        clone = self.data.duplicate_task(task["id"])
        self.assertIsNotNone(clone)
        self.assertNotEqual(clone["id"], task["id"])
        self.assertEqual(clone["title"], "Clean oven (Copy)")
        self.assertEqual(clone["priority"], "p2")
        self.assertEqual(clone["points"], 20)
        self.assertEqual(clone["reminders"], [15, 60])
        self.assertEqual(len(clone["subtasks"]), 1)
        self.assertFalse(clone["subtasks"][0]["completed"])

    def test_calculate_next_due_date_weekdays(self):
        """Test calculating next due date with selected weekdays."""
        # Standard weekly with weekdays
        rec = {
            "type": "weekly",
            "interval": 1,
            "weekdays": [2, 4],  # Wednesday (2) and Friday (4)
        }
        # From Monday 2026-09-28 -> next is Wednesday 2026-09-30
        next_due = calculate_next_due_date("2026-09-28", rec)
        self.assertEqual(next_due, "2026-09-30")

        # Legacy payload format: repeat_every_type was present but repeat_mode was 'after'
        rec_legacy = {
            "enabled": True,
            "repeat_mode": "after",
            "type": "weekly",
            "interval": 1,
            "weekdays": [4],  # Friday
            "repeat_every_type": "repeat_every_weekday",
            "repeat_every_weekday": 0,  # Monday
        }
        # Today in test suite is 2026-09-26 (Saturday)
        # From overdue date 2026-09-22 -> should advance through Friday until > today (2026-10-02)
        next_due_legacy = calculate_next_due_date("2026-09-22", rec_legacy)
        self.assertEqual(next_due_legacy, "2026-10-02")

    def test_complete_weekly_task_with_weekdays_selection(self):
        """Test completing a weekly task with specific weekdays advances to the selected weekday."""
        # Today is 2026-09-26 (Saturday) in test suite
        task = self.data.create_task({
            "title": "Clean pool",
            "due_date": "2026-09-26",
            "recurrence": {
                "enabled": True,
                "repeat_mode": "after",
                "type": "weekly",
                "interval": 1,
                "weekdays": [2],  # Wednesday
                "repeat_every_type": "repeat_every_weekday",  # legacy leftover from previous modal UI
                "repeat_every_weekday": 0,
            },
        })
        completed = self.data.complete_task(task["id"])
        self.assertEqual(completed["status"], "pending")
        # Next Wednesday after 2026-09-26 (Saturday) is 2026-09-30 (Wednesday)
        self.assertEqual(completed["due_date"], "2026-09-30")

    def test_thing_warranty_status(self):
        """Test calculating warranty status for things."""
        thing_none = self.data.create_thing({"name": "No Warranty Thing"})
        self.assertEqual(storage_mod.get_warranty_status(thing_none), const_mod.WARRANTY_STATUS_NONE)

        thing_expired = self.data.create_thing({
            "name": "Old Oven",
            "warranty_expiry": "2026-09-01",
        })
        self.assertEqual(storage_mod.get_warranty_status(thing_expired), const_mod.WARRANTY_STATUS_EXPIRED)

        thing_soon = self.data.create_thing({
            "name": "Washing Machine",
            "warranty_expiry": "2026-10-10",
        })
        self.assertEqual(storage_mod.get_warranty_status(thing_soon), const_mod.WARRANTY_STATUS_EXPIRING_SOON)

        thing_valid = self.data.create_thing({
            "name": "New Fridge",
            "warranty_expiry": "2027-01-01",
            "manufacturer": "Bosch",
            "model": "KGN39",
            "serial_number": "SN12345",
        })
        self.assertEqual(storage_mod.get_warranty_status(thing_valid), const_mod.WARRANTY_STATUS_VALID)
        self.assertEqual(thing_valid["manufacturer"], "Bosch")
        self.assertEqual(thing_valid["model"], "KGN39")

    def test_parts_crud_and_stock_adjustment(self):
        """Test spare parts CRUD operations and stock level adjustments."""
        part = self.data.create_part({
            "name": "HEPA Filter",
            "stock": 5,
            "min_stock": 2,
            "unit": "pcs",
            "unit_cost": 12.50,
            "reorder_url": "https://example.com/filter",
        })
        self.assertIsNotNone(part)
        self.assertEqual(part["name"], "HEPA Filter")
        self.assertEqual(part["stock"], 5)
        self.assertFalse(storage_mod.is_part_low_stock(part))

        # Adjust stock - decrement by 4
        updated = self.data.adjust_part_stock(part["id"], -4)
        self.assertEqual(updated["stock"], 1)
        self.assertTrue(storage_mod.is_part_low_stock(updated))

        # Update part details
        updated2 = self.data.update_part(part["id"], {"name": "HEPA Filter Pro", "min_stock": 1})
        self.assertEqual(updated2["name"], "HEPA Filter Pro")
        self.assertEqual(updated2["min_stock"], 1)

        # Delete part
        success = self.data.delete_part(part["id"])
        self.assertTrue(success)
        self.assertIsNone(self.data.get_part(part["id"]))

    def test_complete_task_with_consumed_parts_and_cost(self):
        """Test completing task deducts consumed parts and calculates total cost."""
        part1 = self.data.create_part({
            "name": "Engine Oil 5W30",
            "stock": 10,
            "min_stock": 3,
            "unit_cost": 15.0,
        })
        part2 = self.data.create_part({
            "name": "Oil Filter",
            "stock": 4,
            "min_stock": 1,
            "unit_cost": 10.0,
        })

        task = self.data.create_task({
            "title": "Oil Change",
            "consumed_parts": [
                {"part_id": part1["id"], "qty": 4},
                {"part_id": part2["id"], "qty": 1},
            ],
            "default_cost": 20.0,
        })

        completed = self.data.complete_task(
            task["id"],
            duration_minutes=45,
            notes="Changed oil and filter successfully",
        )
        self.assertIsNotNone(completed)
        self.assertEqual(completed["status"], "completed")

        # Verify parts stock was deducted
        p1 = self.data.get_part(part1["id"])
        p2 = self.data.get_part(part2["id"])
        self.assertEqual(p1["stock"], 6)
        self.assertEqual(p2["stock"], 3)

        # Verify history entry recorded metadata
        self.assertTrue(len(completed.get("history", [])) > 0)
        hist = completed["history"][-1]
        self.assertEqual(hist["duration_minutes"], 45)
        self.assertEqual(hist["notes"], "Changed oil and filter successfully")
        # cost = 4 * 15.0 + 1 * 10.0 + 20.0 default_cost = 90.0
        self.assertEqual(hist["cost"], 90.0)

    def test_complete_task_with_reading_delta(self):
        """Test completing a reading task records reading value and delta."""
        task = self.data.create_task({
            "title": "Water Meter Reading",
            "task_type": const_mod.TASK_TYPE_READING,
            "reading_unit": "m³",
            "last_reading_value": 150.0,
        })

        completed = self.data.complete_task(
            task["id"],
            reading_value=158.5,
        )
        self.assertEqual(completed["last_reading_value"], 158.5)
        self.assertTrue(len(completed.get("history", [])) > 0)
        hist = completed["history"][-1]
        self.assertEqual(hist["reading_value"], 158.5)
        self.assertEqual(hist["reading_delta"], 8.5)

    def test_skip_task_advances_due_date_without_points(self):
        """Test skipping task advances due date without awarding points or streak."""
        user = self.data.get_users()[0]
        initial_points = user.get("points", 0)

        task = self.data.create_task({
            "title": "Clean Windows",
            "recurrence": {"type": "daily", "interval": 2},
            "due_date": "2026-09-26",
            "points": 50,
            "assigned_to": user["id"],
        })

        skipped = self.data.skip_task(task["id"])
        self.assertIsNotNone(skipped)
        self.assertEqual(skipped["due_date"], "2026-09-28")

        # Points unchanged
        u_after = self.data.get_user(user["id"])
        self.assertEqual(u_after["points"], initial_points)

        # Check history contains skipped action
        self.assertTrue(len(skipped.get("history", [])) > 0)
        hist = skipped["history"][-1]
        self.assertEqual(hist["action"], "skipped")


class TestTaskManagerStorageAsync(unittest.IsolatedAsyncioTestCase):
    """Async test suite for Task Manager storage actions and script triggers."""

    async def test_task_completion_triggers_thing_script(self):
        """Test completing a task linked to a Thing automatically runs its script entity."""
        hass = MagicMock()
        hass.services = MagicMock()
        hass.services.async_call = AsyncMock()

        storage = TaskManagerStorage(hass)
        storage.async_save = AsyncMock()

        thing = storage.data.create_thing({
            "name": "Roborock Brush",
            "script_entity_id": "script.reset_robot_brush",
            "threshold_operator": "<=",
            "target_value": 0,
            "current_value": 0,
        })

        task = storage.data.create_task({
            "title": "Clean Robot Brush",
            "linked_thing_id": thing["id"],
        })

        # Complete task via async_complete_task
        completed_task = await storage.async_complete_task(task["id"])
        self.assertIsNotNone(completed_task)

        # Verify script service was called
        hass.services.async_call.assert_called_once_with(
            "script", "turn_on", {"entity_id": "script.reset_robot_brush"}, blocking=False
        )

        # Verify activity log
        log_actions = [entry["action"] for entry in storage.data.activity_log]
        self.assertIn("thing_script_triggered", log_actions)

    async def test_task_completion_triggers_thing_script_custom_name(self):
        """Test script call when script_entity_id does not have script. prefix."""
        hass = MagicMock()
        hass.services = MagicMock()
        hass.services.async_call = AsyncMock()

        storage = TaskManagerStorage(hass)
        storage.async_save = AsyncMock()

        thing = storage.data.create_thing({
            "name": "Filter",
            "script_entity_id": "custom_filter_reset",
        })

        task = storage.data.create_task({
            "title": "Replace Filter",
            "linked_thing_id": thing["id"],
        })

        await storage.async_complete_task(task["id"])
        hass.services.async_call.assert_called_once_with(
            "script", "custom_filter_reset", {}, blocking=False
        )

    async def test_task_on_complete_entity_action(self):
        """Test completing a task triggers on_complete_entity_id action."""
        hass = MagicMock()
        hass.services = MagicMock()
        hass.services.async_call = AsyncMock()

        storage = TaskManagerStorage(hass)
        storage.async_save = AsyncMock()

        task = storage.data.create_task({
            "title": "Vacuum Living Room",
            "on_complete_entity_id": "button.vacuum_start",
        })

        await storage.async_complete_task(task["id"])

        hass.services.async_call.assert_called_once_with(
            "button", "press", {"entity_id": "button.vacuum_start"}, blocking=False
        )

    async def test_automation_events_fired(self):
        """Test automation events are emitted via hass.bus.async_fire."""
        hass = MagicMock()
        hass.bus = MagicMock()
        hass.bus.async_fire = MagicMock()

        storage = TaskManagerStorage(hass)
        storage.async_save = AsyncMock()

        # 1. Create task
        task = await storage.async_save_task({
            "title": "Water Plants",
            "current_assignee": "user_household",
        })
        created_events = [c for c in hass.bus.async_fire.call_args_list if c[0][0] == const_mod.EVENT_TASK_CREATED]
        self.assertTrue(len(created_events) > 0)
        self.assertEqual(created_events[0][0][1]["task_title"], "Water Plants")

        assigned_events = [c for c in hass.bus.async_fire.call_args_list if c[0][0] == const_mod.EVENT_TASK_ASSIGNED]
        self.assertTrue(len(assigned_events) > 0)

        # 2. Complete task
        await storage.async_complete_task(task["id"])
        completed_events = [c for c in hass.bus.async_fire.call_args_list if c[0][0] == const_mod.EVENT_TASK_COMPLETED]
        self.assertTrue(len(completed_events) > 0)

        # 3. Reset task
        await storage.async_reset_task(task["id"])
        reopened_events = [c for c in hass.bus.async_fire.call_args_list if c[0][0] == const_mod.EVENT_TASK_REOPENED]
        self.assertTrue(len(reopened_events) > 0)

    async def test_duplicate_and_move_task_async(self):
        """Test async_duplicate_task and async_move_task."""
        hass = MagicMock()
        hass.bus = MagicMock()
        hass.bus.async_fire = MagicMock()

        storage = TaskManagerStorage(hass)
        storage.async_save = AsyncMock()

        task = storage.data.create_task({"title": "Clean Balcony"})
        clone = await storage.async_duplicate_task(task["id"])
        self.assertIsNotNone(clone)
        self.assertEqual(clone["title"], "Clean Balcony (Copy)")

        moved = await storage.async_move_task(task["id"], "task_manager")
        self.assertIsNotNone(moved)
        self.assertEqual(moved["title"], "Clean Balcony")

    async def test_complete_external_task_race_condition(self):
        """Test completing external task when provider removes completed item during completion."""
        hass = MagicMock()
        hass.bus = MagicMock()
        hass.bus.async_fire = MagicMock()
        hass.services = MagicMock()
        hass.services.async_call = AsyncMock()

        storage = TaskManagerStorage(hass)
        storage.async_save = AsyncMock()

        storage.data.add_provider("todo.microsoft_todo", "Microsoft ToDo", "microsoft_todo")
        storage.data.external_tasks_cache["todo.microsoft_todo"] = [
            {
                "uid": "ms_task_999",
                "title": "Clean Garage",
                "description": "Recycle boxes",
                "status": "pending",
                "due_date": "2026-09-30",
            }
        ]

        task_id = "ext:todo.microsoft_todo:ms_task_999"

        # Simulate race condition: during async_save, external sync purges completed task from cache
        async def mock_save_side_effect():
            storage.data.external_tasks_cache["todo.microsoft_todo"] = []
        storage.async_save.side_effect = mock_save_side_effect

        result = await storage.async_complete_task(task_id, user_id="user_household")
        self.assertIsNotNone(result)
        self.assertEqual(result["id"], task_id)
        self.assertEqual(result["title"], "Clean Garage")
        self.assertEqual(result["status"], "completed")

        completed_events = [c for c in hass.bus.async_fire.call_args_list if c[0][0] == const_mod.EVENT_TASK_COMPLETED]
        self.assertTrue(len(completed_events) > 0)
        self.assertEqual(completed_events[0][0][1]["task_id"], task_id)

        overlay = storage.data.get_overlay("ms_task_999")
        self.assertIsNotNone(overlay.get("completed_at"))

    async def test_reset_external_task(self):
        """Test reopening/resetting an external task."""
        hass = MagicMock()
        hass.bus = MagicMock()
        hass.bus.async_fire = MagicMock()
        hass.services = MagicMock()
        hass.services.async_call = AsyncMock()

        storage = TaskManagerStorage(hass)
        storage.async_save = AsyncMock()

        storage.data.add_provider("todo.microsoft_todo", "Microsoft ToDo", "microsoft_todo")
        storage.data.external_tasks_cache["todo.microsoft_todo"] = [
            {
                "uid": "ms_task_888",
                "title": "Paint fence",
                "description": "",
                "status": "completed",
            }
        ]
        storage.data.set_overlay("ms_task_888", {"completed_at": "2026-09-29T10:00:00"})

        task_id = "ext:todo.microsoft_todo:ms_task_888"

        result = await storage.async_reset_task(task_id)
        self.assertIsNotNone(result)
        self.assertEqual(result["id"], task_id)
        self.assertEqual(result["status"], "pending")

        reopened_events = [c for c in hass.bus.async_fire.call_args_list if c[0][0] == const_mod.EVENT_TASK_REOPENED]
        self.assertTrue(len(reopened_events) > 0)

        overlay = storage.data.get_overlay("ms_task_888")
        self.assertIsNone(overlay.get("completed_at"))

    async def test_async_sync_providers_lock(self):
        """Test provider sync concurrency control."""
        import asyncio
        hass = MagicMock()
        storage = TaskManagerStorage(hass)
        storage.data.add_provider("todo.test_sync", "Test Sync", "generic")

        orig_read = storage_mod.async_read_external_tasks
        call_count = 0
        async def mock_read(h, e):
            nonlocal call_count
            call_count += 1
            await asyncio.sleep(0.01)
            return []
        storage_mod.async_read_external_tasks = mock_read

        try:
            await asyncio.gather(
                storage.async_sync_providers(),
                storage.async_sync_providers(),
                storage.async_sync_providers(),
            )
            self.assertLessEqual(call_count, 2)
        finally:
            storage_mod.async_read_external_tasks = orig_read

    async def test_async_sync_providers_preserves_cache_when_unavailable(self):
        """Unavailable/missing providers returning None must not clear cached external tasks."""
        hass = MagicMock()
        storage = TaskManagerStorage(hass)
        storage.data.add_provider("todo.ms365", "Microsoft ToDo", "ms365_todo")
        cached = [
            {
                "uid": "ms_1",
                "title": "Existing Cached Task",
                "description": "",
                "status": "pending",
                "due_date": None,
                "due_time": None,
            }
        ]
        storage.data.external_tasks_cache["todo.ms365"] = list(cached)

        orig_read = storage_mod.async_read_external_tasks
        async def mock_read_none(_hass, _eid):
            return None
        storage_mod.async_read_external_tasks = mock_read_none

        try:
            await storage.async_sync_providers()
            self.assertEqual(storage.data.external_tasks_cache["todo.ms365"], cached)
        finally:
            storage_mod.async_read_external_tasks = orig_read

    def test_repeat_every_weekday(self):
        """Test repeat_every_weekday schedule calculation."""
        res = calculate_next_due_date("2026-09-26", {
            "enabled": True,
            "repeat_mode": const_mod.REPEAT_MODE_EVERY,
            "repeat_every_type": const_mod.REPEAT_EVERY_WEEKDAY,
            "repeat_every_weekday": 1,
        })
        self.assertEqual(res, "2026-09-29")

    def test_repeat_every_day_of_month(self):
        """Test repeat_every_day_of_month schedule calculation."""
        res = calculate_next_due_date("2026-09-26", {
            "enabled": True,
            "repeat_mode": const_mod.REPEAT_MODE_EVERY,
            "repeat_every_type": const_mod.REPEAT_EVERY_DAY_OF_MONTH,
            "repeat_every_day_of_month": 15,
        })
        self.assertEqual(res, "2026-10-15")

        res2 = calculate_next_due_date("2026-09-10", {
            "enabled": True,
            "repeat_mode": const_mod.REPEAT_MODE_EVERY,
            "repeat_every_type": const_mod.REPEAT_EVERY_DAY_OF_MONTH,
            "repeat_every_day_of_month": 15,
        })
        self.assertEqual(res2, "2026-09-15")

    def test_repeat_every_weekday_of_month(self):
        """Test repeat_every_weekday_of_month schedule calculation."""
        res = calculate_next_due_date("2026-09-26", {
            "enabled": True,
            "repeat_mode": const_mod.REPEAT_MODE_EVERY,
            "repeat_every_type": const_mod.REPEAT_EVERY_WEEKDAY_OF_MONTH,
            "repeat_every_nth": 2,
            "repeat_every_weekday": 1,
        })
        self.assertEqual(res, "2026-10-13")

    def test_repeat_every_days_before_end_of_month(self):
        """Test repeat_every_days_before_end_of_month calculation."""
        res = calculate_next_due_date("2026-09-20", {
            "enabled": True,
            "repeat_mode": const_mod.REPEAT_MODE_EVERY,
            "repeat_every_type": const_mod.REPEAT_EVERY_DAYS_BEFORE_END_OF_MONTH,
            "repeat_every_days_before_end_of_month": 3,
        })
        self.assertEqual(res, "2026-09-27")

        res2 = calculate_next_due_date("2026-09-28", {
            "enabled": True,
            "repeat_mode": const_mod.REPEAT_MODE_EVERY,
            "repeat_every_type": const_mod.REPEAT_EVERY_DAYS_BEFORE_END_OF_MONTH,
            "repeat_every_days_before_end_of_month": 3,
        })
        self.assertEqual(res2, "2026-10-28")

    def test_pause_resume_task(self):
        """Test pausing and resuming a task."""
        data = TaskManagerData()
        task = data.create_task({"title": "Test Pause", "due_date": "2026-09-26"})
        self.assertTrue(task["is_active"])
        state, _ = data.get_task_effective_state(task["id"])
        self.assertEqual(state, const_mod.TASK_STATE_DUE)

        paused = data.pause_task(task["id"])
        self.assertFalse(paused["is_active"])
        state, _ = data.get_task_effective_state(task["id"])
        self.assertEqual(state, const_mod.TASK_STATE_INACTIVE)

        resumed = data.resume_task(task["id"])
        self.assertTrue(resumed["is_active"])
        state, _ = data.get_task_effective_state(task["id"])
        self.assertEqual(state, const_mod.TASK_STATE_DUE)

        # External task pause & resume
        data.add_provider("todo.external_list", "External List", "generic", "mdi:check")
        data.external_tasks_cache["todo.external_list"] = [
            {"uid": "ext-123", "title": "External Task 1", "status": "needs_action", "due_date": "2026-09-26"}
        ]
        ext_task_id = "ext:todo.external_list:ext-123"
        ext_task = data.get_task(ext_task_id)
        self.assertIsNotNone(ext_task)
        self.assertTrue(ext_task["is_active"])

        ext_paused = data.pause_task(ext_task_id)
        self.assertIsNotNone(ext_paused)
        self.assertFalse(ext_paused["is_active"])
        self.assertFalse(data.get_task(ext_task_id)["is_active"])

        ext_resumed = data.resume_task(ext_task_id)
        self.assertIsNotNone(ext_resumed)
        self.assertTrue(ext_resumed["is_active"])
        self.assertTrue(data.get_task(ext_task_id)["is_active"])

    def test_set_last_done_date(self):
        """Test setting explicit last done date on a recurring task."""
        data = TaskManagerData()
        task = data.create_task({
            "title": "Set Done Test",
            "due_date": "2026-09-26",
            "recurrence": {
                "enabled": True,
                "type": "daily",
                "interval": 2,
                "based_on": "completion_date",
            }
        })
        updated = data.set_last_done_date(task["id"], "2026-09-24")
        self.assertEqual(updated["last_done_date"], "2026-09-24")
        self.assertEqual(updated["times_completed"], 1)
        self.assertEqual(updated["due_date"], "2026-09-26")

    def test_dependencies_and_effective_state(self):
        """Test dependency urgency rank gating in effective state calculation."""
        data = TaskManagerData()
        dep_task = data.create_task({"title": "Clean Filter", "due_date": "2026-09-26"})
        main_task = data.create_task({
            "title": "Run Dishwasher",
            "due_date": "2026-09-26",
            "dependencies": [dep_task["id"]],
        })

        state, _ = data.get_task_effective_state(main_task["id"])
        self.assertEqual(state, const_mod.TASK_STATE_DUE)

        data.complete_task(dep_task["id"])
        state, _ = data.get_task_effective_state(main_task["id"])
        self.assertEqual(state, const_mod.TASK_STATE_DONE)

    def test_ha_overrides_in_effective_state(self):
        """Test HA helper entity overrides for active and due soon."""
        data = TaskManagerData()
        task = data.create_task({
            "title": "Override Task",
            "due_date": "2026-09-28",
            "is_active": True,
            "active_override": "input_boolean.vacation",
            "due_soon_override": "input_number.soon_days",
        })

        hass = MagicMock()
        state_vacation = MagicMock(state="off")
        state_soon = MagicMock(state="5")

        def mock_get(entity_id):
            if entity_id == "input_boolean.vacation":
                return state_vacation
            if entity_id == "input_number.soon_days":
                return state_soon
            return None

        hass.states.get = mock_get

        st, attrs = data.get_task_effective_state(task["id"], hass)
        self.assertEqual(st, const_mod.TASK_STATE_INACTIVE)
        self.assertEqual(attrs["due_soon_days"], 5)

        state_vacation.state = "on"
        st2, _ = data.get_task_effective_state(task["id"], hass)
        self.assertEqual(st2, const_mod.TASK_STATE_DUE_SOON)

    def test_multi_register_reading_task_lifecycle_and_history_deletion(self):
        """Test multi-register reading task creation, completion with deltas, and history entry deletion."""
        data = TaskManagerData()
        # 1. Create task with multiple registers
        task = data.create_task({
            "title": "Electricity Meter Main",
            "task_type": "reading",
            "reading_unit": "kWh",
            "due_date": "2026-09-26",
            "registers": [
                {"name": "HT Bezug", "unit": "kWh", "last_value": 12500.0},
                {"name": "NT Bezug", "unit": "kWh", "last_value": 8300.0},
                {"name": "Einspeisung", "unit": "kWh", "last_value": 3100.0},
            ]
        })

        self.assertEqual(task["task_type"], "reading")
        self.assertEqual(len(task["registers"]), 3)
        self.assertEqual(task["registers"][0]["name"], "HT Bezug")
        self.assertEqual(task["registers"][0]["last_value"], 12500.0)
        self.assertEqual(task["last_reading_value"], 12500.0)

        # 2. Complete task with first reading
        completed1 = data.complete_task(task["id"], readings=[
            {"name": "HT Bezug", "value": 12600.0},
            {"name": "NT Bezug", "value": 8350.0},
            {"name": "Einspeisung", "value": 3140.0},
        ], completed_at="2026-09-26T10:00:00Z")

        self.assertEqual(completed1["times_completed"], 1)
        self.assertEqual(completed1["registers"][0]["last_value"], 12600.0)
        self.assertEqual(completed1["registers"][1]["last_value"], 8350.0)
        self.assertEqual(completed1["registers"][2]["last_value"], 3140.0)
        self.assertEqual(completed1["last_reading_value"], 12600.0)

        # Verify history entry
        self.assertEqual(len(completed1["history"]), 1)
        h1 = completed1["history"][0]
        self.assertIn("readings", h1)
        self.assertEqual(len(h1["readings"]), 3)
        self.assertEqual(h1["readings"][0]["delta"], 100.0)  # 12600 - 12500
        self.assertEqual(h1["readings"][1]["delta"], 50.0)   # 8350 - 8300
        self.assertEqual(h1["readings"][2]["delta"], 40.0)   # 3140 - 3100

        # Check effective state attributes
        state, attrs = data.get_task_effective_state(task["id"])
        self.assertIn("registers", attrs)
        self.assertIn("readings", attrs)
        self.assertEqual(attrs["readings"]["HT Bezug"], 12600.0)
        self.assertEqual(attrs["readings"]["NT Bezug"], 8350.0)
        self.assertEqual(attrs["readings"]["Einspeisung"], 3140.0)

        # 3. Complete task with second reading
        completed2 = data.complete_task(task["id"], readings=[
            {"name": "HT Bezug", "value": 12720.0},
            {"name": "NT Bezug", "value": 8410.0},
            {"name": "Einspeisung", "value": 3190.0},
        ], completed_at="2026-09-27T10:00:00Z")

        self.assertEqual(completed2["times_completed"], 2)
        self.assertEqual(len(completed2["history"]), 2)
        self.assertEqual(completed2["registers"][0]["last_value"], 12720.0)
        h2 = completed2["history"][1]
        self.assertEqual(h2["readings"][0]["delta"], 120.0)  # 12720 - 12600
        self.assertEqual(h2["readings"][1]["delta"], 60.0)   # 8410 - 8350
        self.assertEqual(h2["readings"][2]["delta"], 50.0)   # 3190 - 3140

        # 4. Delete the latest history entry (e.g. user entered typo and wants to remove it)
        success = data.delete_task_history_entry(task["id"], entry_index=1)
        self.assertTrue(success)
        after_delete = data.get_task(task["id"])
        self.assertIsNotNone(after_delete)
        self.assertEqual(len(after_delete["history"]), 1)
        self.assertEqual(after_delete["times_completed"], 1)

        # Check that registers last_values were restored to reading 1!
        self.assertEqual(after_delete["registers"][0]["last_value"], 12600.0)
        self.assertEqual(after_delete["registers"][1]["last_value"], 8350.0)
        self.assertEqual(after_delete["registers"][2]["last_value"], 3140.0)
        self.assertEqual(after_delete["last_reading_value"], 12600.0)
        self.assertEqual(after_delete["last_done_date"], "2026-09-26")

    def test_odometer_thing_and_maintenance_task_lifecycle(self):
        """Test odometer thing threshold tracking and automatic reset upon task completion."""
        data = TaskManagerData()
        # 1. Create car thing with 30,000 km maintenance interval, current odometer 45,000 km
        car = data.create_thing({
            "name": "Family Car",
            "is_odometer": True,
            "target_value": 30000.0,
            "current_value": 45000.0,
            "unit": "km",
        })

        self.assertTrue(car["is_odometer"])
        self.assertEqual(car["current_value"], 45000.0)
        self.assertEqual(car["last_reset_value"], 45000.0)
        self.assertEqual(car["target_value"], 30000.0)
        # Delta is 45000 - 45000 = 0 -> threshold not reached
        self.assertFalse(storage_mod.is_thing_threshold_reached(car))

        # 2. Drive to 60,000 km (15,000 km driven) -> still under 30,000 km
        data.update_thing_value(car["id"], value=60000.0)
        self.assertFalse(storage_mod.is_thing_threshold_reached(car))

        # 3. Create maintenance chore linked to car with 24 months recurrence
        task = data.create_task({
            "title": "Car Major Service",
            "due_date": "2028-09-26",
            "linked_thing_id": car["id"],
            "recurrence": {
                "enabled": True,
                "type": "monthly",
                "interval": 24,
                "based_on": "completion_date",
            }
        })

        # Due date should be 24 months in the future since threshold not reached
        self.assertEqual(task["status"], "pending")
        self.assertTrue(task["due_date"] > "2028-01-01")

        # 4. Car reaches 75,000 km (delta = 75000 - 45000 = 30000 km) -> Threshold reached!
        data.update_thing_value(car["id"], value=75000.0)
        self.assertTrue(storage_mod.is_thing_threshold_reached(car))

        # Check that the task was automatically triggered to today!
        updated_task = data.get_task(task["id"])
        today_str = storage_mod.dt_util.now().date().strftime("%Y-%m-%d")
        self.assertEqual(updated_task["due_date"], today_str)

        # 5. Complete the maintenance task
        completed = data.complete_task(task["id"])
        self.assertEqual(completed["status"], "pending")
        # Recurrence advances due date back to +24 months
        self.assertTrue(completed["due_date"] > today_str)

        # Check that car's last_reset_value was automatically updated to 75,000 km!
        updated_car = data.get_thing(car["id"])
        self.assertEqual(updated_car["current_value"], 75000.0)
        self.assertEqual(updated_car["last_reset_value"], 75000.0)
        # Threshold is no longer reached (delta = 75000 - 75000 = 0 km)
        self.assertFalse(storage_mod.is_thing_threshold_reached(updated_car))


if __name__ == "__main__":
    unittest.main()

