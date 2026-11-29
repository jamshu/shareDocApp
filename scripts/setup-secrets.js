// One-time (idempotent) provisioning on the SECRETS Odoo DB: adds the json field
// x_studio_custom_fields to x_secrets ({ key: fernet(value) }).
// Run: npm run setup:secrets   (reads .env via node --env-file)

const URL_ = (process.env.SECRETS_ODOO_URL || '').replace(/\/$/, '');
const DB = process.env.SECRETS_ODOO_DB;
const USER = process.env.SECRETS_ODOO_USERNAME;
const KEY = process.env.SECRETS_ODOO_API_KEY;
if (!URL_ || !DB || !USER || !KEY) {
	console.error('Set SECRETS_ODOO_URL, SECRETS_ODOO_DB, SECRETS_ODOO_USERNAME, SECRETS_ODOO_API_KEY in .env');
	process.exit(1);
}

async function service(serviceName, method, args) {
	const res = await fetch(`${URL_}/jsonrpc`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service: serviceName, method, args }, id: Date.now() })
	});
	const data = await res.json();
	if (data.error) throw new Error(data.error.data?.message || data.error.message || 'Odoo error');
	return data.result;
}

async function main() {
	const uid = await service('common', 'login', [DB, USER, KEY]);
	if (!uid) throw new Error('Login failed — check SECRETS_ODOO_USERNAME / SECRETS_ODOO_API_KEY');
	const x = (model, method, args = [], kwargs = {}) =>
		service('object', 'execute_kw', [DB, uid, KEY, model, method, args, kwargs]);

	const [modelId] = await x('ir.model', 'search', [[['model', '=', 'x_secrets']]]);
	if (!modelId) throw new Error('x_secrets model not found');
	const found = await x('ir.model.fields', 'search', [[['model_id', '=', modelId], ['name', '=', 'x_studio_custom_fields']]]);
	if (found.length) return console.log('x_secrets.x_studio_custom_fields already exists');
	await x('ir.model.fields', 'create', [{
		model_id: modelId, name: 'x_studio_custom_fields', ttype: 'json', state: 'manual', field_description: 'Custom Fields'
	}]);
	console.log('+ field x_secrets.x_studio_custom_fields (json)');
}

main().catch((e) => {
	console.error('FAILED:', e.message);
	process.exit(1);
});
