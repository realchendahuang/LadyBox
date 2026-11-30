/* Native Linux host entrypoint, window lifecycle, and smoke harness for the LadyBox workbench. */
#include "cage-desktop.h"
#include "native-input.h"

Cage app;

gboolean cage_input_handle(JsonObject *request) {
    return input_handle(request);
}

gboolean cage_valid_workbench(const char *raw, int expected_port, gboolean entry) {
    if (!raw) return FALSE;
    GUri *uri = g_uri_parse(raw, G_URI_FLAGS_NONE, NULL);
    if (!uri) return FALSE;
    int port = g_uri_get_port(uri);
    const char *fragment = g_uri_get_fragment(uri);
    gboolean valid = g_strcmp0(g_uri_get_scheme(uri), "http") == 0 &&
        g_strcmp0(g_uri_get_host(uri), "localhost") == 0 &&
        !g_uri_get_userinfo(uri) && port >= 1024 && port <= 65535 &&
        (!expected_port || expected_port == port) &&
        (!entry || (fragment && strlen(fragment) >= 2));
    g_uri_unref(uri);
    return valid;
}

gboolean cage_valid_subframe(const char *raw, int workbench_port, int ide_port, const char *main_uri) {
    if (!raw || workbench_port < 1024 || !cage_valid_workbench(main_uri, workbench_port, FALSE)) return FALSE;
    if (cage_valid_workbench(raw, workbench_port, FALSE)) return TRUE;
    if (ide_port < 1024 || ide_port > 65535 || ide_port == workbench_port) return FALSE;
    if (!strcmp(raw, "about:blank") || cage_valid_workbench(raw, ide_port, FALSE)) return TRUE;
    char *blob_prefix = g_strdup_printf("blob:http://localhost:%d/", ide_port);
    gboolean valid = g_str_has_prefix(raw, blob_prefix);
    g_free(blob_prefix);
    return valid;
}

static gboolean private_directory(const char *path) {
    if (g_mkdir_with_parents(path, 0700) != 0) return FALSE;
    GFile *file = g_file_new_for_path(path);
    GFileInfo *info = g_file_query_info(file, G_FILE_ATTRIBUTE_STANDARD_TYPE "," G_FILE_ATTRIBUTE_UNIX_UID,
        G_FILE_QUERY_INFO_NOFOLLOW_SYMLINKS, NULL, NULL);
    gboolean valid = info && g_file_info_get_file_type(info) == G_FILE_TYPE_DIRECTORY &&
        g_file_info_get_attribute_uint32(info, G_FILE_ATTRIBUTE_UNIX_UID) == geteuid() && g_chmod(path, 0700) == 0;
    g_clear_object(&info); g_object_unref(file);
    return valid;
}

static gboolean prepare_web_storage(void) {
    char *profile_directory = g_path_get_dirname(app.profile);
    char *root = g_build_filename(profile_directory, "webkit", NULL);
    app.web_data = g_build_filename(root, "data", NULL);
    app.web_cache = g_build_filename(root, "cache", NULL);
    gboolean valid = private_directory(profile_directory) && private_directory(root) &&
        private_directory(app.web_data) && private_directory(app.web_cache);
    g_free(root); g_free(profile_directory);
    return valid;
}

static void script(const char *code) {
    if (app.web && app.port && cage_valid_workbench(webkit_web_view_get_uri(app.web), app.port, FALSE))
        webkit_web_view_evaluate_javascript(app.web, code, -1, NULL, NULL, NULL, NULL, NULL);
}

static void action(const char *name) {
    char *quoted = cage_quote(name);
    char *code = g_strdup_printf("window.cageNativeAction?.(%s)", quoted);
    script(code);
    g_free(code);
    g_free(quoted);
}

static void publish_visibility(void) {
    GdkWindow *window = gtk_widget_get_window(app.window);
    gboolean visible = gtk_widget_get_visible(app.window) && window &&
        !(gdk_window_get_state(window) & GDK_WINDOW_STATE_ICONIFIED);
    script(visible ?
        "window.cageWindowVisible=true;window.dispatchEvent(new Event('cage-window-visibility'));" :
        "window.cageWindowVisible=false;window.dispatchEvent(new Event('cage-window-visibility'));");
}

static gboolean visibility_changed(GtkWidget *widget, GdkEvent *event, gpointer data) {
    (void)widget; (void)event; (void)data;
    publish_visibility();
    return FALSE;
}

static gboolean close_window(GtkWidget *widget, GdkEvent *event, gpointer data) {
    (void)event; (void)data;
    gtk_widget_hide(widget);
    publish_visibility();
    return TRUE;
}

static gboolean quit_idle(gpointer data) {
    (void)data;
    g_application_quit(G_APPLICATION(app.application));
    return G_SOURCE_REMOVE;
}

void cage_request_quit(void) {
    g_idle_add(quit_idle, NULL);
}

static void show_error(const char *message) {
    cage_diagnostic_event(message);
    gtk_label_set_text(GTK_LABEL(app.status), message);
    gtk_stack_set_visible_child_name(GTK_STACK(app.stack), "status");
    gtk_widget_show(app.retry);
}

char *cage_choose_file(GtkFileChooserAction kind, const char *title, const char *filename) {
    if (app.picker_open) return NULL;
    app.picker_open = TRUE;
    GtkWidget *dialog = gtk_file_chooser_dialog_new(title, GTK_WINDOW(app.window), kind,
        "取消", GTK_RESPONSE_CANCEL, kind == GTK_FILE_CHOOSER_ACTION_SAVE ? "保存" : "选择", GTK_RESPONSE_ACCEPT, NULL);
    gtk_file_chooser_set_local_only(GTK_FILE_CHOOSER(dialog), TRUE);
    if (kind == GTK_FILE_CHOOSER_ACTION_SAVE) {
        char *base = g_path_get_basename(filename && *filename ? filename : "LadyBox.cage-theme.json");
        gtk_file_chooser_set_current_name(GTK_FILE_CHOOSER(dialog), base);
        gtk_file_chooser_set_do_overwrite_confirmation(GTK_FILE_CHOOSER(dialog), TRUE);
        g_free(base);
    }
    if (kind != GTK_FILE_CHOOSER_ACTION_SELECT_FOLDER) {
        GtkFileFilter *filter = gtk_file_filter_new();
        gboolean diagnostic = filename && g_str_has_suffix(filename, ".zip");
        gtk_file_filter_set_name(filter, diagnostic ? "诊断包 (*.zip)" : "LadyBox 主题 (*.json)");
        gtk_file_filter_add_pattern(filter, diagnostic ? "*.zip" : "*.json");
        gtk_file_chooser_add_filter(GTK_FILE_CHOOSER(dialog), filter);
    }
    char *path = gtk_dialog_run(GTK_DIALOG(dialog)) == GTK_RESPONSE_ACCEPT
        ? gtk_file_chooser_get_filename(GTK_FILE_CHOOSER(dialog)) : NULL;
    gtk_widget_destroy(dialog);
    app.picker_open = FALSE;
    return path;
}

static void smoke_report(char *evidence) {
    GError *error = NULL;
    if (g_file_set_contents(app.smoke_output, evidence, -1, &error)) app.result = 0;
    else {
        g_printerr("Linux smoke: cannot save report: %s\n", error->message);
        g_clear_error(&error);
    }
    g_free(evidence);
    g_application_quit(G_APPLICATION(app.application));
}

static void smoke_stopped(JsonObject *object, const GError *error, gpointer data) {
    if (error || g_strcmp0(cage_text_member(object, "status"), "prepared") != 0) {
        g_printerr("Linux smoke: controller cleanup failed.\n");
        g_free(data);
        g_application_quit(G_APPLICATION(app.application));
    } else smoke_report(data);
}

static void smoke_snapshot(GObject *source, GAsyncResult *result, gpointer data) {
    char *report = data;
    GError *error = NULL;
    cairo_surface_t *surface = webkit_web_view_get_snapshot_finish(WEBKIT_WEB_VIEW(source), result, &error);
    char *path = g_strconcat(app.smoke_output, ".png", NULL);
    gboolean saved = surface && cairo_surface_write_to_png(surface, path) == CAIRO_STATUS_SUCCESS;
    if (surface) cairo_surface_destroy(surface);
    g_free(path); g_clear_error(&error);
    if (saved && g_strcmp0(app.storage_phase, "seed") == 0) smoke_report(report);
    else if (saved) cage_backend("prepare-update", NULL, smoke_stopped, report);
    else {
        g_printerr("Linux smoke: could not capture rendered workbench.\n");
        g_free(report);
        g_application_quit(G_APPLICATION(app.application));
    }
}

static void smoke_evaluated(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    GError *error = NULL;
    JSCValue *value = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(source), result, &error);
    if (!value || error || !jsc_value_is_object(value)) {
        g_printerr("Linux smoke: authenticated workbench verification failed (error domain=%s, code=%d, object=%d).\n",
            error ? g_quark_to_string(error->domain) : "none", error ? error->code : 0,
            value ? jsc_value_is_object(value) : FALSE);
        g_clear_error(&error); g_clear_object(&value);
        g_application_quit(G_APPLICATION(app.application));
        return;
    }
    char *json = jsc_value_to_json(value, 0);
    JsonParser *parser = json_parser_new();
    gboolean ok = json && json_parser_load_from_data(parser, json, -1, NULL) &&
        JSON_NODE_HOLDS_OBJECT(json_parser_get_root(parser));
    JsonObject *object = ok ? json_node_get_object(json_parser_get_root(parser)) : NULL;
    ok = object && json_object_has_member(object, "success") && json_object_get_boolean_member(object, "success");
    if (ok) {
        json_object_set_string_member(object, "version", CAGE_VERSION);
        json_object_set_int_member(object, "webkitMajor", webkit_get_major_version());
        json_object_set_int_member(object, "webkitMinor", webkit_get_minor_version());
        json_object_set_int_member(object, "webkitMicro", webkit_get_micro_version());
        char *report = cage_json_text(json_parser_get_root(parser));
        webkit_web_view_get_snapshot(app.web, WEBKIT_SNAPSHOT_REGION_VISIBLE, WEBKIT_SNAPSHOT_OPTIONS_NONE,
            NULL, smoke_snapshot, report);
    } else {
        g_printerr("Linux smoke: workbench evidence was incomplete: %s\n", json ? json : "null");
        g_application_quit(G_APPLICATION(app.application));
    }
    g_free(json); g_object_unref(parser); g_object_unref(value);
}

static gboolean start_smoke(gpointer data) {
    (void)data;
    char *phase = cage_quote(app.storage_phase ? app.storage_phase : "");
    char *marker = cage_quote(app.storage_marker ? app.storage_marker : "");
    char *body = g_strdup_printf(
        "let stage='storage';try{"
        "const phase=%s,marker=%s;const storageKey='cage-linux-smoke-persistence';"
        "if(phase==='seed')localStorage.setItem(storageKey,marker);"
        "const storageMarkerMatched=!phase||localStorage.getItem(storageKey)===marker;"
        "if(phase==='verify'&&storageMarkerMatched)localStorage.removeItem(storageKey);"
        "stage='bridge';const bridge=window.cageNativeBridge;"
        "let unauthenticatedBridgeDenied=false;try{await window.webkit.messageHandlers.cageTransport.postMessage({token:'invalid',request:{action:'clipboardRead'}});}catch{unauthenticatedBridgeDenied=true;}"
        "stage='app-update';const update=await bridge.postMessage({action:'appUpdate',operation:'status'});"
        "stage='context';const context=await (await fetch('/api/client/context')).json();"
        "if(context.desktop_gateway&&context.mode!=='local')throw new Error('local workbench not selected');"
        "const scoped={headers:{'X-Cage-Connection':context.connection_id}};"
        "stage='status';const stateResponse=await fetch('/api/status',scoped);const state=await stateResponse.json();"
        "stage='settings';const settingsResponse=await fetch('/api/settings',scoped);await settingsResponse.json();"
        "const root=document.getElementById('root');"
        "const rendered=!!root&&root.innerText.trim().length>40&&root.querySelectorAll('button').length>3;"
        "const success=rendered&&stateResponse.ok&&settingsResponse.ok&&update.phase==='manual'&&unauthenticatedBridgeDenied&&storageMarkerMatched;"
        "return {success,nativeBridgeReady:true,authenticated:stateResponse.ok,"
        "workbenchRendered:rendered,workbenchReadyAcknowledged:true,statusReceived:stateResponse.ok,settingsReceived:settingsResponse.ok,unauthenticatedBridgeDenied,"
        "storageMarkerMatched,localStoragePersisted:phase==='verify'&&storageMarkerMatched};"
        "}catch(error){return {success:false,stage,errorName:error.name};}", phase, marker);
    webkit_web_view_call_async_javascript_function(app.web, body, -1, NULL, NULL, NULL, NULL, smoke_evaluated, NULL);
    g_free(body); g_free(phase); g_free(marker);
    return G_SOURCE_REMOVE;
}

void cage_start_smoke_if_needed(void) {
    if (app.smoke_output && !app.smoke_started) {
        app.smoke_started = TRUE;
        g_idle_add(start_smoke, NULL);
    }
}

static void bootstrapped(JsonObject *object, const GError *error, gpointer data) {
    (void)data;
    app.bootstrapping = FALSE;
    gtk_widget_set_sensitive(app.retry, TRUE);
    if (error) {
        cage_diagnostic_event(error->message);
        gboolean chinese = FALSE;
        for (const char *p = error->message; *p; p = g_utf8_next_char(p)) {
            gunichar value = g_utf8_get_char(p);
            if (value >= 0x4E00 && value <= 0x9FFF) { chinese = TRUE; break; }
        }
        if (chinese) show_error(error->message);
        else {
            char *message = g_strdup_printf("启动工作台失败：本机后台未返回可识别的原因（错误码 %d）。请点击“重试连接”；仍失败时请保留此提示并反馈给维护者。", error->code);
            show_error(message); g_free(message);
        }
        return;
    }
    const char *status = cage_text_member(object, "status");
    app.needs_update = strcmp(status, "ready") != 0;
    if (!strcmp(status, "upgrade_pending")) {
        gtk_label_set_text(GTK_LABEL(app.status), cage_text_member(object, "message"));
        gtk_widget_show(app.existing); gtk_widget_show(app.complete);
        return;
    }
    const char *url = cage_text_member(object, "url");
    if ((strcmp(status, "ready") && strcmp(status, "existing")) || !cage_valid_workbench(url, 0, TRUE)) {
        show_error("后台返回了无效的工作台入口。"); return;
    }
    GUri *uri = g_uri_parse(url, G_URI_FLAGS_NONE, NULL);
    app.port = g_uri_get_port(uri);
    g_uri_unref(uri);
    int ide_port = 0;
    if (json_object_has_member(object, "ide_port")) {
        JsonNode *node = json_object_get_member(object, "ide_port");
        if (node && JSON_NODE_HOLDS_VALUE(node) && json_node_get_value_type(node) == G_TYPE_INT64) {
            gint64 val = json_node_get_int(node);
            if (val >= 1024 && val <= 65535 && (int)val != app.port) ide_port = (int)val;
        }
    }
    app.ide_port = ide_port;
    app.ready = FALSE;
    cage_bridge_install();
    gtk_window_set_title(GTK_WINDOW(app.window), app.needs_update ? "LadyBox（更新待完成）" : "LadyBox");
    webkit_web_view_load_uri(app.web, url);
}

void cage_bootstrap(const char *option) {
    if (app.bootstrapping) return;
    app.bootstrapping = TRUE;
    gtk_label_set_text(GTK_LABEL(app.status), "正在连接 LadyBox 工作台…");
    gtk_stack_set_visible_child_name(GTK_STACK(app.stack), "status");
    gtk_widget_hide(app.retry); gtk_widget_hide(app.existing); gtk_widget_hide(app.complete);
    cage_backend("desktop", option, bootstrapped, NULL);
}

static void retry_clicked(GtkButton *button, gpointer data) { (void)button; (void)data; cage_bootstrap(NULL); }
static void existing_clicked(GtkButton *button, gpointer data) { (void)button; (void)data; cage_bootstrap("--existing"); }

static void complete_clicked(GtkButton *button, gpointer data) {
    (void)button; (void)data;
    GtkWidget *dialog = gtk_message_dialog_new(GTK_WINDOW(app.window), GTK_DIALOG_MODAL, GTK_MESSAGE_QUESTION, GTK_BUTTONS_OK_CANCEL,
        "请先保存文件。继续后将停止 LadyBox 环境并完成后台更新，终端任务会结束，项目和登录状态会保留。");
    gboolean accepted = gtk_dialog_run(GTK_DIALOG(dialog)) == GTK_RESPONSE_OK;
    gtk_widget_destroy(dialog);
    if (accepted) cage_bootstrap("--complete-update");
}

static gboolean decide_policy(WebKitWebView *web, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type, gpointer data) {
    (void)web; (void)data;
    if (type == WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) { webkit_policy_decision_ignore(decision); return TRUE; }
    if (type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION) {
        WebKitNavigationPolicyDecision *nav_decision = WEBKIT_NAVIGATION_POLICY_DECISION(decision);
        WebKitNavigationAction *navigation = webkit_navigation_policy_decision_get_navigation_action(nav_decision);
        const char *uri = webkit_uri_request_get_uri(webkit_navigation_action_get_request(navigation));
        if (cage_valid_workbench(uri, app.port, FALSE)) {
            return FALSE;
        }
        /* Only permit non-top-level IDE iframe loads while the top document is already the verified workbench. */
        const char *current_uri = webkit_web_view_get_uri(web);
        gboolean user_link_click = webkit_navigation_action_get_navigation_type(navigation) == WEBKIT_NAVIGATION_TYPE_LINK_CLICKED;
        if (!user_link_click && cage_valid_subframe(uri, app.port, app.ide_port, current_uri)) {
            return FALSE;
        }
        webkit_policy_decision_ignore(decision);
        return TRUE;
    }
    return FALSE;
}

static gboolean deny_permission(WebKitWebView *web, WebKitPermissionRequest *request, gpointer data) {
    (void)web; (void)data; webkit_permission_request_deny(request); return TRUE;
}

static gboolean workbench_file_chooser(WebKitWebView *web, WebKitFileChooserRequest *request, gpointer data) {
    (void)data;
    /* Browser uploads, avatars and imports use the host's native HTML chooser. */
    if (cage_valid_workbench(webkit_web_view_get_uri(web), app.port, FALSE)) return FALSE;
    webkit_file_chooser_request_cancel(request);
    return TRUE;
}

static void deny_download(WebKitWebContext *context, WebKitDownload *download, gpointer data) {
    (void)context; (void)data; webkit_download_cancel(download);
}

static gboolean deny_context_menu(WebKitWebView *web, WebKitContextMenu *menu, GdkEvent *event, WebKitHitTestResult *hit, gpointer data) {
    (void)web; (void)menu; (void)event; (void)hit; (void)data; return TRUE;
}

static void load_changed(WebKitWebView *web, WebKitLoadEvent event, gpointer data) {
    (void)data;
    if (event == WEBKIT_LOAD_STARTED) app.navigation_failed = FALSE;
    if (event == WEBKIT_LOAD_COMMITTED && app.port &&
        !cage_valid_workbench(webkit_web_view_get_uri(web), app.port, FALSE)) {
        webkit_web_view_stop_loading(web);
        show_error("拦截到非工作台顶层跳转，请重新连接。");
        return;
    }
    if (event == WEBKIT_LOAD_FINISHED && !app.navigation_failed && cage_valid_workbench(webkit_web_view_get_uri(web), app.port, FALSE)) {
        gtk_stack_set_visible_child_name(GTK_STACK(app.stack), "web");
        gtk_widget_grab_focus(GTK_WIDGET(web));
        publish_visibility();
    }
}

static gboolean load_failed(WebKitWebView *web, WebKitLoadEvent event, const char *uri, GError *error, gpointer data) {
    (void)web; (void)event; (void)uri; (void)data;
    app.navigation_failed = TRUE;
    if (error) cage_diagnostic_event(error->message);
    char *message = g_strdup_printf("打开工作台失败：内置网页组件未能加载本机后台（错误码 %d）。请点击“重试连接”；仍失败时请保留此错误提示并反馈给维护者。后台任务不会因此自动结束。", error ? error->code : 0);
    show_error(message);
    g_free(message);
    return TRUE;
}

static void process_terminated(WebKitWebView *web, WebKitWebProcessTerminationReason reason, gpointer data) {
    (void)web; (void)reason; (void)data;
    show_error("工作台显示进程已退出。后台任务保留，可重试连接。");
}

static void menu_action(GSimpleAction *simple, GVariant *parameter, gpointer data) {
    (void)parameter; (void)data;
    const char *name = g_action_get_name(G_ACTION(simple));
    if (!strcmp(name, "closeWindow")) { gtk_widget_hide(app.window); publish_visibility(); }
    else if (!strcmp(name, "quit")) {
        if (app.window && app.stack && app.web &&
            gtk_stack_get_visible_child(GTK_STACK(app.stack)) == GTK_WIDGET(app.web)) {
            if (!gtk_widget_get_visible(app.window)) gtk_widget_show(app.window);
            gtk_window_deiconify(GTK_WINDOW(app.window));
            gtk_window_present(GTK_WINDOW(app.window));
            publish_visibility();
            action("quit");
        } else {
            g_application_quit(G_APPLICATION(app.application));
        }
    } else if (!strcmp(name, "updates")) {
        GtkWidget *dialog = gtk_message_dialog_new(GTK_WINDOW(app.window), GTK_DIALOG_MODAL, GTK_MESSAGE_INFO, GTK_BUTTONS_CLOSE,
            "Linux 版本通过安装包更新。请保存文件、停止环境并退出 LadyBox，再安装已核对摘要的官方新版本。");
        gtk_dialog_run(GTK_DIALOG(dialog)); gtk_widget_destroy(dialog);
    } else if (!strcmp(name, "about")) {
        gtk_show_about_dialog(GTK_WINDOW(app.window), "program-name", "LadyBox", "version", CAGE_VERSION,
            "comments", "本机隔离编码工作区", "license-type", GTK_LICENSE_MIT_X11, NULL);
    } else action(name);
}

static void register_app_action(const char *name, const char *accelerator) {
    GSimpleAction *simple = g_simple_action_new(name, NULL);
    g_signal_connect(simple, "activate", G_CALLBACK(menu_action), NULL);
    g_action_map_add_action(G_ACTION_MAP(app.application), G_ACTION(simple));
    g_object_unref(simple);
    if (accelerator) {
        char *full = g_strconcat("app.", name, NULL);
        const char *accelerators[] = {accelerator, NULL};
        gtk_application_set_accels_for_action(app.application, full, accelerators);
        g_free(full);
    }
}

static void create_window(void) {
    app.window = gtk_application_window_new(app.application);
    gtk_window_set_title(GTK_WINDOW(app.window), "LadyBox");
    gtk_window_set_default_size(GTK_WINDOW(app.window), 1200, 780);
    gtk_widget_set_size_request(app.window, 900, 560);
    gtk_window_set_icon_name(GTK_WINDOW(app.window), "io.github.realchendahuang.ladybox");
    g_signal_connect(app.window, "delete-event", G_CALLBACK(close_window), NULL);
    g_signal_connect(app.window, "window-state-event", G_CALLBACK(visibility_changed), NULL);
    g_signal_connect(app.window, "map-event", G_CALLBACK(visibility_changed), NULL);
    g_signal_connect(app.window, "unmap-event", G_CALLBACK(visibility_changed), NULL);
    g_object_get(gtk_settings_get_default(), "gtk-application-prefer-dark-theme", &app.initial_dark, NULL);
    GtkWidget *layout = gtk_box_new(GTK_ORIENTATION_VERTICAL, 0);
    gtk_container_add(GTK_CONTAINER(app.window), layout);
    /* Workbench shortcuts stay in JavaScript so terminal/browser focus rules apply. */
    register_app_action("openProject", NULL);
    register_app_action("newTab", NULL);
    register_app_action("newTerminal", NULL);
    register_app_action("closeTab", NULL);
    register_app_action("closeWindow", NULL);
    register_app_action("quit", "<Primary>q");
    register_app_action("settings", NULL);
    register_app_action("updates", NULL);
    register_app_action("about", NULL);
    app.stack = gtk_stack_new();
    gtk_box_pack_start(GTK_BOX(layout), app.stack, TRUE, TRUE, 0);
    GtkWidget *status_box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 16);
    gtk_widget_set_margin_start(status_box, 48); gtk_widget_set_margin_end(status_box, 48);
    gtk_widget_set_margin_top(status_box, 48); gtk_widget_set_valign(status_box, GTK_ALIGN_START);
    app.status = gtk_label_new("正在启动 LadyBox 工作台…");
    gtk_label_set_line_wrap(GTK_LABEL(app.status), TRUE);
    gtk_label_set_xalign(GTK_LABEL(app.status), 0);
    gtk_box_pack_start(GTK_BOX(status_box), app.status, FALSE, FALSE, 0);
    app.retry = gtk_button_new_with_label("重试连接");
    app.existing = gtk_button_new_with_label("打开现有环境保存文件");
    app.complete = gtk_button_new_with_label("保存后停止环境并完成更新");
    GtkWidget *buttons[] = {app.retry, app.existing, app.complete};
    for (guint i = 0; i < G_N_ELEMENTS(buttons); i++) {
        gtk_widget_set_halign(buttons[i], GTK_ALIGN_START);
        gtk_box_pack_start(GTK_BOX(status_box), buttons[i], FALSE, FALSE, 0);
    }
    g_signal_connect(app.retry, "clicked", G_CALLBACK(retry_clicked), NULL);
    g_signal_connect(app.existing, "clicked", G_CALLBACK(existing_clicked), NULL);
    g_signal_connect(app.complete, "clicked", G_CALLBACK(complete_clicked), NULL);
    gtk_stack_add_named(GTK_STACK(app.stack), status_box, "status");
    /* Workbench layout persists within this private Cage profile. No system
     * browser profile or guest browser data is shared with this WebView. */
    WebKitWebsiteDataManager *storage = webkit_website_data_manager_new(
        "base-data-directory", app.web_data, "base-cache-directory", app.web_cache, NULL);
    WebKitWebContext *context = webkit_web_context_new_with_website_data_manager(storage);
    g_object_unref(storage);
    webkit_web_context_set_sandbox_enabled(context, TRUE);
    webkit_website_data_manager_set_network_proxy_settings(webkit_web_context_get_website_data_manager(context), WEBKIT_NETWORK_PROXY_MODE_NO_PROXY, NULL);
    g_signal_connect(context, "download-started", G_CALLBACK(deny_download), NULL);
    app.content = webkit_user_content_manager_new();
    g_signal_connect(app.content, "script-message-with-reply-received::cageTransport", G_CALLBACK(cage_bridge_received), NULL);
    webkit_user_content_manager_register_script_message_handler_with_reply(app.content, "cageTransport", NULL);
    app.web = WEBKIT_WEB_VIEW(g_object_new(WEBKIT_TYPE_WEB_VIEW, "web-context", context, "user-content-manager", app.content, NULL));
    input_initialize(app.web);
    g_object_unref(context);
    WebKitSettings *web_settings = webkit_web_view_get_settings(app.web);
    webkit_settings_set_enable_developer_extras(web_settings, FALSE);
    webkit_settings_set_javascript_can_open_windows_automatically(web_settings, FALSE);
    webkit_settings_set_enable_write_console_messages_to_stdout(web_settings, FALSE);
    g_signal_connect(app.web, "decide-policy", G_CALLBACK(decide_policy), NULL);
    g_signal_connect(app.web, "permission-request", G_CALLBACK(deny_permission), NULL);
    g_signal_connect(app.web, "run-file-chooser", G_CALLBACK(workbench_file_chooser), NULL);
    g_signal_connect(app.web, "context-menu", G_CALLBACK(deny_context_menu), NULL);
    g_signal_connect(app.web, "load-changed", G_CALLBACK(load_changed), NULL);
    g_signal_connect(app.web, "load-failed", G_CALLBACK(load_failed), NULL);
    g_signal_connect(app.web, "web-process-terminated", G_CALLBACK(process_terminated), NULL);
    gtk_stack_add_named(GTK_STACK(app.stack), GTK_WIDGET(app.web), "web");
    gtk_widget_show_all(app.window);
    cage_bootstrap(NULL);
}

static void activate(GtkApplication *application, gpointer data) {
    (void)application; (void)data;
    if (!app.window) create_window();
    else { gtk_widget_show(app.window); gtk_window_deiconify(GTK_WINDOW(app.window)); gtk_window_present(GTK_WINDOW(app.window)); publish_visibility(); }
}

static gboolean smoke_deadline(gpointer data) {
    (void)data;
    g_printerr("Linux smoke: timed out before a ready, authenticated workbench.\n");
    g_application_quit(G_APPLICATION(app.application));
    return G_SOURCE_REMOVE;
}

static void smoke_diagnostics_ready(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    GError *error = NULL;
    JSCValue *value = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(source), result, &error);
    if (value) {
        char *json = jsc_value_to_json(value, 0);
        g_printerr("Linux smoke startup diagnostics: %s\n", json ? json : "unavailable");
        g_free(json); g_object_unref(value);
    } else g_printerr("Linux smoke: JavaScript diagnostics unavailable.\n");
    g_clear_error(&error);
}

static gboolean smoke_diagnostics(gpointer data) {
    (void)data;
    if (app.ready || !app.web) return G_SOURCE_REMOVE;
    const char *body =
        "const state=await fetch('/api/status');const settings=await fetch('/api/settings');"
        "const descriptor=Object.getOwnPropertyDescriptor(window,'webkit');"
        "return {bridgeAvailable:!!window.cageNativeBridge,bridgeInit:window.cageLinuxBridgeInit||'not-injected',webkitConfigurable:descriptor?.configurable,transportPresent:!!window.webkit?.messageHandlers?.cageTransport,readyState:document.readyState,"
        "renderedButtons:document.querySelectorAll('button').length,statusStatus:state.status,settingsStatus:settings.status};";
    webkit_web_view_call_async_javascript_function(app.web, body, -1, NULL, NULL, "cage-smoke-diagnostics", NULL, smoke_diagnostics_ready, NULL);
    return G_SOURCE_REMOVE;
}

static int self_test(void) {
    g_assert_true(cage_valid_workbench("http://localhost:23456/#secret", 23456, TRUE));
    g_assert_true(cage_valid_workbench("http://localhost:23456/", 23456, FALSE));
    g_assert_false(cage_valid_workbench("http://localhost:23456/", 23456, TRUE));
    g_assert_false(cage_valid_workbench("http://localhost:23457/#secret", 23456, TRUE));
    g_assert_false(cage_valid_workbench("http://127.0.0.1:23456/#secret", 23456, TRUE));
    g_assert_false(cage_valid_workbench("http://localhost.evil.test:23456/#secret", 23456, TRUE));
    g_assert_false(cage_valid_workbench("http://user@localhost:23456/#secret", 23456, TRUE));
    g_assert_false(cage_valid_workbench("https://localhost:23456/#secret", 23456, TRUE));
    g_assert_false(cage_valid_workbench("file:///tmp/workbench.html", 0, FALSE));
    g_assert_false(cage_valid_workbench("javascript:alert(1)", 0, FALSE));
    g_assert_false(cage_valid_workbench("http://localhost:80/#secret", 0, TRUE));
    g_assert_true(cage_valid_subframe("http://localhost:23456/panel", 23456, 23457, "http://localhost:23456/"));
    g_assert_true(cage_valid_subframe("http://localhost:23457/?folder=/workspace", 23456, 23457, "http://localhost:23456/"));
    g_assert_true(cage_valid_subframe("about:blank", 23456, 23457, "http://localhost:23456/"));
    g_assert_true(cage_valid_subframe("blob:http://localhost:23457/1234-5678", 23456, 23457, "http://localhost:23456/"));
    g_assert_false(cage_valid_subframe("http://localhost:23457/", 23456, 23457, "https://attacker.example/"));
    g_assert_false(cage_valid_subframe("http://localhost:29999/", 23456, 23457, "http://localhost:23456/"));
    g_assert_false(cage_valid_subframe("http://127.0.0.1:23457/", 23456, 23457, "http://localhost:23456/"));
    g_assert_false(cage_valid_subframe("javascript:alert(1)", 23456, 23457, "http://localhost:23456/"));
    g_print("Linux desktop origin policy: 19 checks passed.\n");
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--self-test")) return self_test();
    if (argc == 2 && !strcmp(argv[1], "--version")) { g_print("LadyBox %s\n", CAGE_VERSION); return 0; }
    if (argc == 3 && !strcmp(argv[1], "--smoke-test") && g_path_is_absolute(argv[2]) && g_getenv("LADYBOX_CONFIG")) {
        app.smoke_output = g_strdup(argv[2]); app.result = 1;
        app.storage_phase = g_getenv("CAGE_SMOKE_STORAGE_PHASE");
        app.storage_marker = g_getenv("CAGE_SMOKE_STORAGE_MARKER");
        if (app.storage_phase && (g_strcmp0(app.storage_phase, "seed") && g_strcmp0(app.storage_phase, "verify"))) return 2;
        if (app.storage_phase && (!app.storage_marker || !*app.storage_marker || strlen(app.storage_marker) > 128)) return 2;
    } else if (argc != 1) {
        g_printerr("Usage: cage-desktop [--version | --self-test | --smoke-test /absolute/report.json]\nSmoke tests require an isolated LADYBOX_CONFIG.\n");
        return 2;
    }
    if (geteuid() == 0) { g_printerr("LadyBox 桌面需要以普通用户运行，请勿使用 sudo 启动。\n"); return 1; }
    char *executable = g_file_read_link("/proc/self/exe", NULL);
    if (!executable) { g_printerr("无法定位 LadyBox 安装目录。\n"); return 1; }
    char *directory = g_path_get_dirname(executable);
    app.backend = g_build_filename(directory, "cage", NULL);
    g_free(directory); g_free(executable);
    if (!g_file_test(app.backend, G_FILE_TEST_IS_EXECUTABLE)) { g_printerr("安装目录缺少 LadyBox 后台，请重新安装。\n"); return 1; }
    const char *configured = g_getenv("LADYBOX_CONFIG");
    app.profile = configured && *configured ? g_canonicalize_filename(configured, NULL)
        : g_build_filename(g_get_home_dir(), ".ladybox", "config.json", NULL);
    g_setenv("LADYBOX_CONFIG", app.profile, TRUE);
    g_log_set_default_handler(cage_diagnostic_glib, NULL);
    if (!prepare_web_storage()) {
        g_printerr("无法创建 LadyBox 私有界面数据目录，请检查配置目录的所有者、权限或符号链接。\n");
        return 1;
    }
    char *hash = g_compute_checksum_for_string(G_CHECKSUM_SHA256, app.profile, -1);
    char *id = g_strdup_printf("app.cage.desktop.p%.24s", hash);
    app.application = gtk_application_new(id, G_APPLICATION_FLAGS_NONE);
    g_free(hash); g_free(id);
    g_signal_connect(app.application, "activate", G_CALLBACK(activate), NULL);
    if (app.smoke_output) {
        g_timeout_add_seconds(120, smoke_deadline, NULL);
        g_timeout_add_seconds(15, smoke_diagnostics, NULL);
    }
    int status = g_application_run(G_APPLICATION(app.application), 1, argv);
    if (app.window) gtk_widget_destroy(app.window);
    g_object_unref(app.application);
    g_free(app.backend); g_free(app.profile); g_free(app.token); g_free(app.smoke_output);
    g_free(app.web_data); g_free(app.web_cache);
    g_clear_object(&app.content);
    return status ? status : app.result;
}
