const express = require('express');
const request = require('supertest');

jest.mock('../lib/v2', () => ({
  isAmbiguousTripId: jest.fn(() => false),
  getBusPosition: jest.fn(),
  getShapesForTrip: jest.fn(),
  getStopsElementsForTrip: jest.fn(),
  getTripSequence: jest.fn(),
}));

const handlers = require('../lib/v2');
const app = express();
app.use('/v2', require('../routes/v2'));

describe('identificadores de viaje en endpoints v2', () => {
  const tripId = '0567e258-9837-49f9-b0e1-c6b69cfee060@20261223';
  const endpoints = [
    ['busPosition', 'getBusPosition'],
    ['geojson', 'getShapesForTrip'],
    ['geojson/paradas', 'getStopsElementsForTrip'],
    ['tripSequence', 'getTripSequence'],
  ];

  test.each(endpoints)('%s acepta el identificador original', async (endpoint, handler) => {
    handlers[handler].mockResolvedValueOnce([]);
    await request(app).get(`/v2/${endpoint}/${encodeURIComponent(tripId)}`).expect(200);
    expect(handlers[handler]).toHaveBeenCalledWith(tripId);
  });

  test.each(endpoints)('%s rechaza caracteres no admitidos', async (endpoint) => {
    await request(app).get(`/v2/${endpoint}/trip%20invalido`).expect(400);
  });
});
