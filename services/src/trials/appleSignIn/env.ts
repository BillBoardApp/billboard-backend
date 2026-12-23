export const requiredEnv = (name: string): string => {
  const value = (process.env[name] ?? "").trim();
  if (!value) throw new Error(`${name} must be configured for the Sign in with Apple trial`);
  return value;
};
