-- 旧后台账号体系（admin_users）整体移除：身份唯一来源是 users.role。
-- 基线 0001 已不再创建该表；本迁移用于清理已在生产/既有库中存在的旧表。
DROP TABLE IF EXISTS admin_users;
