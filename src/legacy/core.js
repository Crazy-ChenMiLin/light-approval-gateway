export function json(data, status = 200) {
  return Response.json(data, { status });
}

export function isAdmin(request, env) {
  return (
    Boolean(env.ADMIN_API_KEY) &&
    request.headers.get('Authorization') === `Bearer ${env.ADMIN_API_KEY}`
  );
}
