#include "cage-desktop.h"

typedef struct {
    GSubprocess *process;
    GCancellable *cancel;
    guint deadline;
    gsize output_limit;
    BackendCallback callback;
    gpointer data;
} Command;

// Linux packages are installed by the system. The App only learns whether a
// newer package was published, so the workbench can point to it.
static char *update_latest;
static gboolean update_checking;
typedef struct {
    GSubprocess *process;
    GCancellable *cancel;
    guint deadline;
    PendingReply *pending;
} UpdateCheck;

#define DIAGNOSTIC_BUCKET_CAPACITY 10
#define DIAGNOSTIC_REFILL_WINDOW_US (G_GINT64_CONSTANT(60) * G_USEC_PER_SEC)
#define DIAGNOSTIC_REFILL_INTERVAL_US (DIAGNOSTIC_REFILL_WINDOW_US / DIAGNOSTIC_BUCKET_CAPACITY)
#define DIAGNOSTIC_MAX_INFLIGHT 2

static _Thread_local gboolean diagnostic_in_progress = FALSE;
static GMutex diagnostic_lock;
static gint diagnostic_inflight = 0;
static gint64 diagnostic_tokens = DIAGNOSTIC_BUCKET_CAPACITY;
static gint64 diagnostic_last_refill_us = 0;
static gboolean diagnostic_refill_initialized = FALSE;

static void diagnostic_exited(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    g_subprocess_wait_finish(G_SUBPROCESS(source), result, NULL);
    g_atomic_int_add(&diagnostic_inflight, -1);
}

static void diagnostic_sent(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    GSubprocess *process = G_SUBPROCESS(source);
    g_subprocess_communicate_utf8_finish(process, result, NULL, NULL, NULL);
    g_subprocess_wait_async(process, NULL, diagnostic_exited, NULL);
}

static gboolean diagnostic_try_acquire(void) {
    gboolean allowed = FALSE;
    g_mutex_lock(&diagnostic_lock);
    gint64 now = g_get_monotonic_time();
    if (!diagnostic_refill_initialized) {
        diagnostic_last_refill_us = now;
        diagnostic_refill_initialized = TRUE;
    } else if (now > diagnostic_last_refill_us) {
        gint64 elapsed = now - diagnostic_last_refill_us;
        gint64 added = elapsed / DIAGNOSTIC_REFILL_INTERVAL_US;
        if (added > 0) {
            diagnostic_tokens = MIN((gint64)DIAGNOSTIC_BUCKET_CAPACITY, diagnostic_tokens + added);
            if (diagnostic_tokens >= DIAGNOSTIC_BUCKET_CAPACITY) {
                diagnostic_last_refill_us = now;
            } else {
                diagnostic_last_refill_us += added * DIAGNOSTIC_REFILL_INTERVAL_US;
            }
        }
    }
    if (diagnostic_tokens > 0 && g_atomic_int_get(&diagnostic_inflight) < DIAGNOSTIC_MAX_INFLIGHT) {
        diagnostic_tokens--;
        g_atomic_int_inc(&diagnostic_inflight);
        allowed = TRUE;
    }
    g_mutex_unlock(&diagnostic_lock);
    return allowed;
}

void cage_diagnostic_event(const char *message) {
    if (!app.backend || !app.profile || !message || !*message) return;
    if (diagnostic_in_progress) return;
    diagnostic_in_progress = TRUE;
    if (!diagnostic_try_acquire()) {
        diagnostic_in_progress = FALSE;
        return;
    }
    GSubprocessLauncher *launcher = g_subprocess_launcher_new(G_SUBPROCESS_FLAGS_STDIN_PIPE | G_SUBPROCESS_FLAGS_STDOUT_SILENCE | G_SUBPROCESS_FLAGS_STDERR_SILENCE);
    g_subprocess_launcher_setenv(launcher, "LADYBOX_CONFIG", app.profile, TRUE);
    GSubprocess *process = g_subprocess_launcher_spawn(launcher, NULL, app.backend, "diagnostic-event", NULL);
    g_object_unref(launcher);
    if (!process) {
        g_atomic_int_add(&diagnostic_inflight, -1);
        diagnostic_in_progress = FALSE;
        return;
    }
    char *valid = g_utf8_make_valid(message, -1);
    char *limited = g_utf8_substring(valid, 0, MIN(g_utf8_strlen(valid, -1), 4096));
    char *quoted = cage_quote(limited);
    char *body = g_strdup_printf("{\"source\":\"native\",\"message\":%s}", quoted);
    g_subprocess_communicate_utf8_async(process, body, NULL, diagnostic_sent, NULL);
    g_object_unref(process); g_free(body); g_free(quoted); g_free(limited); g_free(valid);
    diagnostic_in_progress = FALSE;
}

void cage_diagnostic_glib(const gchar *domain, GLogLevelFlags level, const gchar *message, gpointer data) {
    (void)data;
    if (!diagnostic_in_progress &&
        !(level & G_LOG_FLAG_RECURSION) &&
        (level & (G_LOG_LEVEL_ERROR | G_LOG_LEVEL_CRITICAL | G_LOG_LEVEL_WARNING))) {
        cage_diagnostic_event(message);
    }
    g_log_default_handler(domain, level, message, NULL);
}

static gboolean command_timeout(gpointer data) {
    Command *command = data;
    command->deadline = 0;
    g_cancellable_cancel(command->cancel);
    g_subprocess_force_exit(command->process);
    return G_SOURCE_REMOVE;
}

static void command_finished(GObject *source, GAsyncResult *result, gpointer data) {
    Command *command = data;
    GError *error = NULL;
    char *output = NULL;
    JsonParser *parser = json_parser_new();
    JsonObject *object = NULL;
    if (command->deadline) g_source_remove(command->deadline);
    if (g_subprocess_communicate_utf8_finish(G_SUBPROCESS(source), result, &output, NULL, &error)) {
        if (!output || strlen(output) > command->output_limit || !json_parser_load_from_data(parser, output, -1, NULL) ||
            !JSON_NODE_HOLDS_OBJECT(json_parser_get_root(parser))) {
            g_set_error_literal(&error, G_IO_ERROR, G_IO_ERROR_INVALID_DATA, "LadyBox 后台未返回有效状态，请查看私有配置中的 logs/。");
        } else {
            object = json_node_get_object(json_parser_get_root(parser));
            if (!g_subprocess_get_successful(command->process)) {
                const char *message = cage_text_member(object, "message");
                g_set_error_literal(&error, G_IO_ERROR, G_IO_ERROR_FAILED,
                    *message ? message : "LadyBox 后台操作失败，请查看 logs/。");
            }
        }
    }
    command->callback(object, error, command->data);
    g_clear_error(&error);
    g_free(output);
    g_object_unref(parser);
    g_object_unref(command->process);
    g_object_unref(command->cancel);
    g_free(command);
}

void cage_backend_arguments_limited(const char *const *args, guint seconds, gsize output_limit, BackendCallback callback, gpointer data) {
    GError *error = NULL;
    GSubprocessLauncher *launcher = g_subprocess_launcher_new(G_SUBPROCESS_FLAGS_STDOUT_PIPE | G_SUBPROCESS_FLAGS_STDERR_SILENCE);
    g_subprocess_launcher_setenv(launcher, "LADYBOX_CONFIG", app.profile, TRUE);
    if (g_strcmp0(args[1], "desktop") == 0) {
        char owner[32];
        g_snprintf(owner, sizeof(owner), "%ld", (long)getpid());
        g_subprocess_launcher_setenv(launcher, "CAGE_DESKTOP_OWNER_PID", owner, TRUE);
    }
    GSubprocess *process = g_subprocess_launcher_spawnv(launcher, args, &error);
    g_object_unref(launcher);
    if (!process) {
        callback(NULL, error, data);
        g_clear_error(&error);
        return;
    }
    Command *command = g_new0(Command, 1);
    command->process = process;
    command->cancel = g_cancellable_new();
    command->callback = callback;
    command->data = data;
    command->output_limit = output_limit;
    command->deadline = g_timeout_add_seconds(seconds, command_timeout, command);
    g_subprocess_communicate_utf8_async(process, NULL, command->cancel, command_finished, command);
}

void cage_backend_arguments(const char *const *args, guint seconds, BackendCallback callback, gpointer data) {
    cage_backend_arguments_limited(args, seconds, 65536, callback, data);
}

void cage_backend(const char *action, const char *option, BackendCallback callback, gpointer data) {
    const char *args[] = {app.backend, action, "--json", option, NULL};
    cage_backend_arguments(args, 180, callback, data);
}

void cage_backend_reply_finished(JsonObject *object, const GError *error, gpointer data) {
    PendingReply *pending = data;
    if (error) cage_reply_error(pending->reply, error->message);
    else {
        if (pending->sync) {
            json_object_set_int_member(object, "revision", pending->revision);
            const char *id = cage_text_member(object, "files");
            if (*id && (pending->generation != cage_clipboard_generation || pending->revision != cage_clipboard_current_revision())) {
                const char *args[] = {app.backend, "clipboard-files", "--json", "--connection", pending->connection, "release", id, NULL};
                cage_backend_arguments(args, 10, cage_clipboard_cache_ignored, NULL);
            }
        }
        JsonNode *node = json_node_new(JSON_NODE_OBJECT);
        json_node_set_object(node, object);
        char *json = json_to_string(node, FALSE);
        cage_reply_json(pending->reply, pending->context, json);
        g_free(json); json_node_free(node);
    }
    cage_pending_free(pending);
}

void cage_reply_update_state(WebKitScriptMessageReply *reply, JSCContext *context) {
    const char *text = CAGE_CLIENT_ONLY
        ? "轻量客户端使用独立安装包更新。退出客户端后更换程序；连接配置会保留，云端任务继续运行。"
        : "Linux 版本使用系统安装包更新。请保存工作、停止环境并退出 LadyBox，再安装新版 .deb；用户数据会保留。";
    char *version = cage_quote(CAGE_VERSION), *message = cage_quote(text), *latest = update_latest ? cage_quote(update_latest) : NULL;
    char *state = latest
        ? g_strdup_printf("{\"phase\":\"manual\",\"currentVersion\":%s,\"latestVersion\":%s,\"message\":%s}", version, latest, message)
        : g_strdup_printf("{\"phase\":\"manual\",\"currentVersion\":%s,\"message\":%s}", version, message);
    cage_reply_json(reply, context, state);
    g_free(state); g_free(version); g_free(message); g_free(latest);
}

static gboolean update_check_timeout(gpointer data) {
    UpdateCheck *check = data;
    check->deadline = 0;
    g_cancellable_cancel(check->cancel);
    g_subprocess_force_exit(check->process);
    return G_SOURCE_REMOVE;
}

static void update_check_finished(GObject *source, GAsyncResult *result, gpointer data) {
    UpdateCheck *check = data;
    char *output = NULL;
    if (check->deadline) g_source_remove(check->deadline);
    // The backend writes one state per line; the last line is the result. A
    // failed or unreadable check keeps what an earlier check found.
    if (g_subprocess_communicate_utf8_finish(G_SUBPROCESS(source), result, &output, NULL, NULL) && output && strlen(output) <= 65536) {
        g_strchomp(output);
        const char *line = strrchr(output, '\n');
        line = line ? line + 1 : output;
        JsonParser *parser = json_parser_new();
        if (json_parser_load_from_data(parser, line, -1, NULL) && JSON_NODE_HOLDS_OBJECT(json_parser_get_root(parser))) {
            JsonObject *state = json_node_get_object(json_parser_get_root(parser));
            const char *phase = cage_text_member(state, "phase"), *latest = cage_text_member(state, "latestVersion");
            gsize length = strlen(latest);
            if (!strcmp(phase, "available") && length > 0 && length <= 64 &&
                strspn(latest, "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-") == length) {
                g_free(update_latest);
                update_latest = g_strdup(latest);
            } else if (!strcmp(phase, "current")) g_clear_pointer(&update_latest, g_free);
        }
        g_object_unref(parser);
    }
    update_checking = FALSE;
    cage_reply_update_state(check->pending->reply, check->pending->context);
    cage_pending_free(check->pending);
    g_free(output);
    g_object_unref(check->process);
    g_object_unref(check->cancel);
    g_free(check);
}

void cage_update_check(WebKitScriptMessageReply *reply, JSCContext *context) {
    const char *args[] = {app.backend, "app-update", "check", NULL};
    GSubprocessLauncher *launcher = g_subprocess_launcher_new(G_SUBPROCESS_FLAGS_STDOUT_PIPE | G_SUBPROCESS_FLAGS_STDERR_SILENCE);
    g_subprocess_launcher_setenv(launcher, "LADYBOX_CONFIG", app.profile, TRUE);
    GSubprocess *process = update_checking ? NULL : g_subprocess_launcher_spawnv(launcher, args, NULL);
    g_object_unref(launcher);
    if (!process) { cage_reply_update_state(reply, context); return; }
    UpdateCheck *check = g_new0(UpdateCheck, 1);
    check->process = process;
    check->cancel = g_cancellable_new();
    check->pending = cage_pending_reply(reply, context);
    check->deadline = g_timeout_add_seconds(150, update_check_timeout, check);
    update_checking = TRUE;
    g_subprocess_communicate_utf8_async(process, NULL, check->cancel, update_check_finished, check);
}

void cage_session_refreshed(JsonObject *object, const GError *error, gpointer data) {
    PendingReply *pending = data;
    const char *url = cage_text_member(object, "url");
    if (error || !cage_valid_workbench(url, 0, TRUE))
        cage_reply_error(pending->reply, error ? error->message : "工作台会话恢复失败，请重新连接。");
    else {
        char *quoted = cage_quote(url);
        char *json = g_strdup_printf("{\"url\":%s}", quoted);
        cage_reply_json(pending->reply, pending->context, json);
        g_free(json); g_free(quoted);
    }
    cage_pending_free(pending);
}
