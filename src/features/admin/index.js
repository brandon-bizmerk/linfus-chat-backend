// Feature 08 — Cuentas, perfiles, administración y marca.
//   accounts   setup, login/logout, invitations, password recovery / change, sessions ("cerrar sesión en otros dispositivos")
//   profile    own profile (names, title, pronouns, phone, time zone, custom fields, photo) + full profile for the panel
//   members    Administración > Miembros (account types, transfer ownership, deactivate, guest expiry, sessions, CSV)
//   groups     user groups (@handle mentions, members, default channels)
//   workspace  name, logo, time zone, default channels, policies + their enforcement
//   analytics  activity tracking + Resumen (active members, messages per day, top channels, storage)
//   auditlog   Registro de auditoría (filters, redaction of private conversations, CSV)
//   exporter   Exportar datos (Slack-format ZIP via fflate, background job)
//   retention  Retención (delete messages older than N days via jobs)
//   twofactor  Verificación en dos pasos (TOTP + recovery codes) and the admin 2FA requirement
// Other features can read the policies through ctx.policies (get(), allows(threshold, user), fileProblem(name, size)).
const { create: createPolicies } = require('./policies');
const { makeKit } = require('./kit');

async function register(ctx) {
  const policies = createPolicies({ db: ctx.db, maxUploadMb: Math.floor(ctx.config.MAX_UPLOAD_BYTES / 1048576) });
  await policies.load(); // get()/allows()/fileProblem() stay synchronous (in-memory copy, refreshed by save())
  ctx.policies = policies;
  const kit = makeKit(ctx, policies);
  kit.twoFactor = require('./twofactor').create(ctx);
  await require('./accounts').register(ctx, kit);
  await require('./profile').register(ctx, kit);
  await require('./groups').register(ctx, kit);
  await require('./members').register(ctx, kit);
  await require('./workspace').register(ctx, kit);
  await require('./analytics').register(ctx, kit);
  await require('./auditlog').register(ctx, kit);
  await require('./exporter').register(ctx, kit);
  await require('./retention').register(ctx, kit);
  await require('./twofactor').register(ctx, kit, kit.twoFactor);
  // admin routes/actions wait until an admin turns on 2FA when the workspace requires it
  ctx.auth.registerAdminGuard(async (user) => ((await kit.twoFactor.mustHave(user)) && !(await kit.twoFactor.enabled(user.id))
    ? 'Activa la verificación en dos pasos (Preferencias › Cuenta) para usar las herramientas de administración' : null));
  ctx.admin = { policies, touch: kit.touch, updateMember: kit.updateMember, analytics: kit.analytics, runRetention: kit.runRetention, buildExport: kit.buildExport };
}

module.exports = { register };
