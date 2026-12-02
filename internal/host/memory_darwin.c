//go:build darwin && cgo

#include <dispatch/dispatch.h>
#include <stdlib.h>

extern void goHostOnMemoryPressure(unsigned long flags);

typedef struct cage_mp_watcher {
    dispatch_queue_t queue;
    dispatch_source_t source;
    dispatch_semaphore_t done_sem;
} cage_mp_watcher;

static void cage_mp_on_event(void *ctx) {
    cage_mp_watcher *w = (cage_mp_watcher *)ctx;
    if (w == NULL || w->source == NULL) {
        return;
    }
    unsigned long flags = dispatch_source_get_data(w->source);
    goHostOnMemoryPressure(flags);
}

static void cage_mp_on_cancel(void *ctx) {
    cage_mp_watcher *w = (cage_mp_watcher *)ctx;
    if (w == NULL) {
        return;
    }
    dispatch_semaphore_t sem = w->done_sem;
    dispatch_release(w->source);
    dispatch_release(w->queue);
    dispatch_semaphore_signal(sem);
}

cage_mp_watcher *cageMemoryPressureStart(void) {
    cage_mp_watcher *w = (cage_mp_watcher *)calloc(1, sizeof(cage_mp_watcher));
    if (w == NULL) {
        return NULL;
    }
    w->done_sem = dispatch_semaphore_create(0);
    if (w->done_sem == NULL) {
        free(w);
        return NULL;
    }
    w->queue = dispatch_queue_create("host.memorypressure", DISPATCH_QUEUE_SERIAL);
    if (w->queue == NULL) {
        dispatch_release(w->done_sem);
        free(w);
        return NULL;
    }
    unsigned long mask = DISPATCH_MEMORYPRESSURE_NORMAL | DISPATCH_MEMORYPRESSURE_WARN | DISPATCH_MEMORYPRESSURE_CRITICAL;
    w->source = dispatch_source_create(DISPATCH_SOURCE_TYPE_MEMORYPRESSURE, 0, mask, w->queue);
    if (w->source == NULL) {
        dispatch_release(w->queue);
        dispatch_release(w->done_sem);
        free(w);
        return NULL;
    }
    dispatch_set_context(w->source, w);
    dispatch_source_set_event_handler_f(w->source, cage_mp_on_event);
    dispatch_source_set_cancel_handler_f(w->source, cage_mp_on_cancel);
    dispatch_resume(w->source);
    return w;
}

void cageMemoryPressureStop(cage_mp_watcher *w) {
    if (w == NULL) {
        return;
    }
    dispatch_source_cancel(w->source);
    dispatch_semaphore_wait(w->done_sem, DISPATCH_TIME_FOREVER);
    dispatch_release(w->done_sem);
    free(w);
}
