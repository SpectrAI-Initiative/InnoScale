import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location('bootstrap_flows', Path(__file__).with_name('bootstrap-flows.py'))
flows = importlib.util.module_from_spec(spec)
spec.loader.exec_module(flows)


class ExecutionConfigTests(unittest.TestCase):
    def test_identical_config_is_read_only(self):
        admin = Mock()
        admin.get.side_effect = [[{'id':'execution-1','providerId':'phone-create','authenticationConfig':'config-1'}],
                                 {'id':'config-1','alias':flows.PHONE_CREATE_CONFIG,'config':{'hideName':'true'}}]
        flows.configure_execution(admin, 'registration form', 'phone-create', {'hideName':'true'})
        admin.call.assert_not_called()

    def test_changed_config_preserves_id_without_delete(self):
        admin = Mock()
        admin.get.side_effect = [[{'id':'execution-1','providerId':'phone-create','authenticationConfig':'config-1'}],
                                 {'id':'config-1','alias':flows.PHONE_CREATE_CONFIG,'config':{'hideName':'false'}}]
        flows.configure_execution(admin, 'registration form', 'phone-create', {'hideName':'true'})
        admin.call.assert_called_once_with('PUT','/authentication/config/config-1',
            {'id':'config-1','alias':flows.PHONE_CREATE_CONFIG,'config':{'hideName':'true'}},expect=(204,))

    def test_new_execution_gets_config_once(self):
        admin = Mock()
        admin.get.return_value = [{'id':'execution-1','providerId':'phone-create'}]
        flows.configure_execution(admin, 'registration form', 'phone-create', {'hideName':'true'})
        admin.call.assert_called_once_with('POST','/authentication/executions/execution-1/config',
            {'alias':flows.PHONE_CREATE_CONFIG,'config':{'hideName':'true'}})

    def test_missing_execution_fails_without_mutation(self):
        admin = Mock()
        admin.get.return_value = []
        with self.assertRaises(RuntimeError):
            flows.configure_execution(admin, 'registration form', 'phone-create', {})
        admin.call.assert_not_called()


if __name__ == '__main__':
    unittest.main()
