package io.hiday.app.timer

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import io.hiday.app.HidayApp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.concurrent.TimeUnit

/// Sends waiting taps once there's a connection, even if hiday was closed
/// in the meantime. The iPhone can only do this while the app is open;
/// Android lets WorkManager wake it when the network comes back. It goes
/// through the same model, and so the same queue, as the screen.
class QueueSync(private val context: Context) : BackgroundSync {
    companion object {
        private const val NAME = "send-waiting-timer-taps"
    }

    override fun schedule() {
        val request = OneTimeWorkRequestBuilder<Worker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(NAME, ExistingWorkPolicy.KEEP, request)
    }

    class Worker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
        override suspend fun doWork(): Result = withContext(Dispatchers.Main) {
            val model = (applicationContext as HidayApp).hub.signedInModel() ?: return@withContext Result.success()
            if (model.sync()) Result.success() else Result.retry()
        }
    }
}
