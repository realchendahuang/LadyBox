#include "cage-desktop.h"
#include "cage-bridge-contract.gen.h"

static void handle_download_action(const char *name, JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context) {
    const char *id = cage_text_member(request, "id");
    const char *operation = !strcmp(name, "saveBrowserDownload") ? "save" : cage_text_member(request, "operation");
    if (!g_uuid_string_is_valid(id) || (strcmp(operation, "save") && strcmp(operation, "open") && strcmp(operation, "reveal"))) {
        cage_reply_error(reply, "下载操作无效。");
    } else if (app.picker_open) {
        cage_reply_error(reply, "请先完成当前文件窗口。");
    } else {
        char *path = NULL;
        if (!strcmp(operation, "save")) {
            app.picker_open = TRUE;
            GtkWidget *dialog = gtk_file_chooser_dialog_new("将下载另存为到本机", GTK_WINDOW(app.window), GTK_FILE_CHOOSER_ACTION_SAVE,
                "取消", GTK_RESPONSE_CANCEL, "保存", GTK_RESPONSE_ACCEPT, NULL);
            char *base = g_path_get_basename(cage_text_member(request, "name"));
            gtk_file_chooser_set_current_name(GTK_FILE_CHOOSER(dialog), *base ? base : "download");
            gtk_file_chooser_set_do_overwrite_confirmation(GTK_FILE_CHOOSER(dialog), TRUE);
            if (gtk_dialog_run(GTK_DIALOG(dialog)) == GTK_RESPONSE_ACCEPT) path = gtk_file_chooser_get_filename(GTK_FILE_CHOOSER(dialog));
            gtk_widget_destroy(dialog); g_free(base); app.picker_open = FALSE;
        }
        if (!strcmp(operation, "save") && !path) cage_reply_json(reply, context, "{\"canceled\":true}");
        else {
            const char *connection = cage_text_member(request, "connection_id");
            const char *args[] = {app.backend, "browser-file", "--json", "--connection", *connection ? connection : "local", operation, id, path, NULL};
            cage_backend_arguments(args, 1800, cage_backend_reply_finished, cage_pending_reply(reply, context));
        }
        g_free(path);
    }
}

static void handle_theme_import(WebKitScriptMessageReply *reply, JSCContext *context) {
    if (app.picker_open) { cage_reply_error(reply, "请先完成当前文件选择。"); return; }
    char *path = cage_choose_file(GTK_FILE_CHOOSER_ACTION_OPEN, "导入主题", NULL);
    if (!path) cage_reply_string(reply, context, "");
    else {
        /* Only read a regular local file, with a hard allocation bound. */
        GFile *file = g_file_new_for_path(path);
        GFileInfo *info = g_file_query_info(file, G_FILE_ATTRIBUTE_STANDARD_TYPE "," G_FILE_ATTRIBUTE_STANDARD_SIZE,
            G_FILE_QUERY_INFO_NONE, NULL, NULL);
        gboolean regular = info && g_file_info_get_file_type(info) == G_FILE_TYPE_REGULAR && g_file_info_get_size(info) <= MAX_THEME;
        GFileInputStream *stream = regular ? g_file_read(file, NULL, NULL) : NULL;
        char *contents = g_malloc(MAX_THEME + 2);
        gsize length = 0;
        gboolean ok = stream && g_input_stream_read_all(G_INPUT_STREAM(stream), contents, MAX_THEME + 1, &length, NULL, NULL);
        if (ok && length <= MAX_THEME && g_utf8_validate(contents, length, NULL) && !memchr(contents, 0, length)) {
            contents[length] = 0;
            cage_reply_string(reply, context, contents);
        } else cage_reply_error(reply, "请选择不超过 256 KB 的 UTF-8 JSON 主题文件。");
        g_clear_object(&stream); g_clear_object(&info); g_object_unref(file); g_free(contents);
    }
    g_free(path);
}

static void handle_theme_export(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context) {
    const char *contents = cage_text_member(request, "text");
    JsonParser *theme_parser = json_parser_new();
    gboolean valid = strlen(contents) <= MAX_THEME && json_parser_load_from_data(theme_parser, contents, -1, NULL) &&
        JSON_NODE_HOLDS_OBJECT(json_parser_get_root(theme_parser));
    JsonObject *theme = valid ? json_node_get_object(json_parser_get_root(theme_parser)) : NULL;
    JsonNode *version = theme ? json_object_get_member(theme, "version") : NULL;
    valid = theme && !strcmp(cage_text_member(theme, "format"), "cage-theme") && version &&
        JSON_NODE_HOLDS_VALUE(version) && json_node_get_value_type(version) == G_TYPE_INT64 && json_node_get_int(version) == 1;
    if (!valid) cage_reply_error(reply, "主题文件格式无效。");
    else if (app.picker_open) cage_reply_error(reply, "请先完成当前文件选择。");
    else {
        char *path = cage_choose_file(GTK_FILE_CHOOSER_ACTION_SAVE, "导出主题", cage_text_member(request, "filename"));
        if (!path) cage_reply_json(reply, context, "false");
        else if (g_file_set_contents(path, contents, -1, NULL)) cage_reply_json(reply, context, "true");
        else cage_reply_error(reply, "主题未能导出，请检查保存位置的权限。");
        g_free(path);
    }
    g_object_unref(theme_parser);
}

gboolean cage_bridge_received(WebKitUserContentManager *manager, JSCValue *value, WebKitScriptMessageReply *reply, gpointer data) {
    (void)manager; (void)data;
    char *json = jsc_value_to_json(value, 0);
    JsonParser *parser = json_parser_new();
    if (!json || strlen(json) > 30 * 1024 * 1024 || !json_parser_load_from_data(parser, json, -1, NULL) ||
        !JSON_NODE_HOLDS_OBJECT(json_parser_get_root(parser))) {
        cage_reply_error(reply, "原生请求格式无效。");
        goto done;
    }
    JsonObject *envelope = json_node_get_object(json_parser_get_root(parser));
    if (!app.token || g_strcmp0(cage_text_member(envelope, "token"), app.token) != 0 ||
        !cage_valid_workbench(webkit_web_view_get_uri(app.web), app.port, FALSE)) {
        cage_reply_error(reply, "请求来源无效。");
        goto done;
    }
    JsonNode *request_node = json_object_get_member(envelope, "request");
    if (!request_node || !JSON_NODE_HOLDS_OBJECT(request_node)) {
        cage_reply_error(reply, "原生请求格式无效。");
        goto done;
    }
    JsonObject *request = json_node_get_object(request_node);
    const char *name = cage_text_member(request, "action");
    JSCContext *context = jsc_value_get_context(value);
    if (!strcmp(name, "remoteInput")) {
        cage_reply_json(reply, context, cage_input_handle(request) ? "true" : "false");
    } else if (!strcmp(name, "exportDiagnostics")) {
        if (app.picker_open) cage_reply_error(reply, "请先完成当前文件窗口。");
        else {
            char *path = cage_choose_file(GTK_FILE_CHOOSER_ACTION_SAVE, "导出诊断包", "cage-diagnostics.zip");
            if (!path) cage_reply_json(reply, context, "{\"canceled\":true}");
            else {
                const char *connection = cage_text_member(request, "connection_id");
                const char *args[] = {app.backend, "diagnostics", "--json", "--connection", *connection ? connection : "local", path, NULL};
                cage_backend_arguments(args, 60, cage_backend_reply_finished, cage_pending_reply(reply, context));
                g_free(path);
            }
        }
    } else if (!strcmp(name, "workbenchReady")) {
        if (app.needs_update) cage_reply_error(reply, "后台版本尚未同步，更新未完成。");
        else {
            app.ready = TRUE;
            cage_reply_json(reply, context, "true");
            cage_start_smoke_if_needed();
        }
    } else if (!strcmp(name, "appReference")) {
        const char *kind = cage_text_member(request, "kind");
        const char *uri = !strcmp(kind, "source") ? "https://github.com/realchendahuang/LadyBox/commits/main"
            : !strcmp(kind, "releases") ? "https://github.com/realchendahuang/LadyBox/releases" : NULL;
        if (!uri) cage_reply_error(reply, "未知的项目页面");
        else {
            GError *error = NULL;
            if (g_app_info_launch_default_for_uri(uri, NULL, &error)) cage_reply_json(reply, context, "true");
            else { cage_reply_error(reply, "无法打开项目页面，请检查默认浏览器"); g_clear_error(&error); }
        }
    } else if (!strcmp(name, "appUpdate")) {
        const char *operation = cage_text_member(request, "operation");
        if (strcmp(operation, "status") && strcmp(operation, "check") && strcmp(operation, "install") && strcmp(operation, "cancel"))
            cage_reply_error(reply, "更新操作无效。");
        else if (!strcmp(operation, "check") && !CAGE_CLIENT_ONLY) cage_update_check(reply, context);
        else cage_reply_update_state(reply, context);
    } else if (!strcmp(name, "desktopFileAction")) {
        const char *id = cage_text_member(request, "id"), *connection = cage_text_member(request, "connection_id");
        if (!g_uuid_string_is_valid(id)) cage_reply_error(reply, "文件打开标识无效。");
        else {
            const char *args[] = {app.backend, "desktop-file", "--json", "--connection", *connection ? connection : "local", id, NULL};
            cage_backend_arguments(args, 1800, cage_backend_reply_finished, cage_pending_reply(reply, context));
        }
    } else if (!strcmp(name, "saveBrowserDownload") || !strcmp(name, "browserDownloadAction")) {
        handle_download_action(name, request, reply, context);
    } else if (!strcmp(name, "shareLocalProject")) {
        const char *connection = cage_text_member(request, "connection_id"), *mode = cage_text_member(request, "mode");
        if (app.picker_open || !*connection || (strcmp(mode, "read") && strcmp(mode, "write"))) {
            cage_reply_error(reply, "请在云端工作台重新选择项目。");
        } else {
            const char *prompt = !strcmp(mode, "write") ? "云端 Lady Box 可以读取、修改和删除所选项目中的文件。" : "云端 Lady Box 可以读取所选项目中的文件。";
            char *path = cage_choose_file(GTK_FILE_CHOOSER_ACTION_SELECT_FOLDER, prompt, NULL);
            if (path) {
                const char *args[] = {app.backend, "share-project", "--json", "--connection", connection, mode, path, NULL};
                cage_backend_arguments(args, 90, cage_backend_reply_finished, cage_pending_reply(reply, context));
            } else cage_reply_json(reply, context, "{\"canceled\":true}");
            g_free(path);
        }
    } else if (!strcmp(name, "chooseFolder")) {
        if (app.picker_open) cage_reply_error(reply, "请先完成当前文件选择。");
        else {
            const char *prompt = !strcmp(cage_text_member(request, "purpose"), "environmentStorage")
                ? "请选择用于保存镜像和虚拟磁盘的空文件夹。" : "仅此文件夹会与 Lady Box 共享。请选择具体项目。";
            char *path = cage_choose_file(GTK_FILE_CHOOSER_ACTION_SELECT_FOLDER, prompt, NULL);
            cage_reply_string(reply, context, path ? path : "");
            g_free(path);
        }
    } else if (!strcmp(name, "clipboardRead")) {
        cage_clipboard_read(reply, context);
    } else if (!strcmp(name, "clipboardRevision")) {
        char revision[32]; g_snprintf(revision, sizeof(revision), "%lu", (unsigned long)cage_clipboard_current_revision());
        cage_reply_json(reply, context, revision);
    } else if (!strcmp(name, "clipboardSyncCancel")) {
        cage_clipboard_generation++; cage_reply_json(reply, context, "true");
    } else if (!strcmp(name, "clipboardSyncRelease")) {
        cage_clipboard_sync_release(request, reply, context);
    } else if (!strcmp(name, "clipboardSyncRead")) {
        cage_clipboard_sync_read(request, reply, context);
    } else if (!strcmp(name, "clipboardSyncWrite")) {
        cage_clipboard_sync_write(request, reply, context);
    } else if (!strcmp(name, "clipboardReadContent")) {
        cage_clipboard_read_content(reply, context);
    } else if (!strcmp(name, "chooseUploadFiles")) {
        cage_handle_choose_upload_files(request, reply, context);
    } else if (!strcmp(name, "uploadHostFiles")) {
        cage_handle_upload_host_files(request, reply, context);
    } else if (!strcmp(name, "clipboardWrite")) {
        cage_clipboard_write(request, reply, context);
    } else if (!strcmp(name, "appearance")) {
        const char *mode = cage_text_member(request, "mode");
        const char *background = cage_text_member(request, "background");
        GdkRGBA color;
        gboolean valid = (!strcmp(mode, "light") || !strcmp(mode, "dark") || !strcmp(mode, "system")) &&
            strlen(background) == 7 && background[0] == '#' && strspn(background + 1, "0123456789abcdefABCDEF") == 6 &&
            gdk_rgba_parse(&color, background);
        if (!valid) cage_reply_error(reply, "外观参数无效。");
        else {
            g_object_set(gtk_settings_get_default(), "gtk-application-prefer-dark-theme",
                !strcmp(mode, "system") ? app.initial_dark : !strcmp(mode, "dark"), NULL);
            webkit_web_view_set_background_color(app.web, &color);
            cage_reply_json(reply, context, "true");
        }
    } else if (!strcmp(name, "importTheme")) {
        handle_theme_import(reply, context);
    } else if (!strcmp(name, "exportTheme")) {
        handle_theme_export(request, reply, context);
    } else if (!strcmp(name, "refreshSession")) {
        cage_backend("desktop", app.needs_update ? "--existing" : NULL, cage_session_refreshed, cage_pending_reply(reply, context));
    } else if (!strcmp(name, "reconnect")) {
        cage_reply_json(reply, context, "true"); cage_bootstrap(NULL);
    } else if (!strcmp(name, "quitNow")) {
        cage_reply_json(reply, context, "true"); cage_request_quit();
    } else cage_reply_error(reply, "未知原生操作。");
done:
    g_free(json); g_object_unref(parser);
    return TRUE;
}

void cage_bridge_install(void) {
    /* WebKitGTK does not expose the sender frame on its reply signal. Only the
     * exact workbench's top document receives this nonce; the host validates it
     * again, and the workbench CSP prohibits frames. The raw transport alone
     * confers no native capabilities. */
    g_free(app.token);
    app.token = g_uuid_string_random();
    char *token = cage_quote(app.token);
    char *code = g_strdup_printf(
        "(()=>{'use strict';window.cageLinuxBridgeInit='injected';if(window!==window.top||location.protocol!=='http:'||location.hostname!=='localhost'||location.port!=='%d')return;"
        "window.cageLinuxBridgeInit='origin-valid';window.cageNativeIMEAvailable=true;try{"
        "const transport=window.webkit.messageHandlers.cageTransport;const token=%s;"
        "const cage=Object.freeze({postMessage(request){return transport.postMessage({token,request});}});"
        "Object.defineProperty(window,'cageNativeBridge',{value:cage,writable:false,configurable:false});"
        "window.cageLinuxBridgeInit='ready';}catch(error){window.cageLinuxBridgeInit=error.name;}"
        "})();", app.port, token);
    /* The host allowlist narrows injection; the script and native receiver
     * both enforce the exact controller port. */
    char *origin = g_strdup("http://localhost/*");
    const char *allowed[] = {origin, NULL};
    WebKitUserScript *user_script = webkit_user_script_new(code, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME,
        WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, allowed, NULL);
    webkit_user_content_manager_remove_all_scripts(app.content);
    webkit_user_content_manager_add_script(app.content, user_script);
    webkit_user_script_unref(user_script);
    g_free(code); g_free(origin); g_free(token);
}
