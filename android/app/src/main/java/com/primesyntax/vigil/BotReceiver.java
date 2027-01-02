package com.primesyntax.vigil;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Téléphone rallumé, appli mise à jour ou contrôle régulier : le bot hébergé doit tourner. */
public class BotReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) { BotService.ensure(c); }
}
